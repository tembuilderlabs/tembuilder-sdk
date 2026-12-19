// Command e2e is a fresh consumer app for the Go SDK. e2e/run.sh creates an
// empty module, requires the SDK (the local checkout or a published tag) and
// runs it, so it proves the module as users get it: version, webhooks and,
// with TEMBUILDER_API_KEY, TEMBUILDER_BASE_URL, TEMBUILDER_SMOKE_TEMPLATE and
// TEMBUILDER_PARAMETER_TEMPLATE, real renders.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/exec"
	"slices"
	"strings"
	"time"

	tembuilder "github.com/tembuilderlabs/tembuilder-sdk/go"
)

func step(name string) { fmt.Println("- " + name) }

func check(condition bool, format string, args ...any) {
	if !condition {
		log.Fatalf("FAIL: "+format, args...)
	}
}

func must[T any](value T, err error) T {
	if err != nil {
		log.Fatalf("FAIL: %v", err)
	}
	return value
}

func offline() {
	step("installed version " + tembuilder.Version)
	if expected := os.Getenv("EXPECTED_VERSION"); expected != "" {
		check(tembuilder.Version == expected, "version %s != %s", tembuilder.Version, expected)
	}

	step("webhook signature vectors")
	var contract struct {
		Secret  string `json:"secret"`
		Vectors []struct {
			Name      string `json:"name"`
			Timestamp string `json:"timestamp"`
			Signature string `json:"signature"`
			Body      string `json:"body"`
			Now       int64  `json:"now"`
			Valid     bool   `json:"valid"`
		} `json:"vectors"`
	}
	check(json.Unmarshal(must(os.ReadFile(os.Getenv("WEBHOOK_VECTORS"))), &contract) == nil, "read webhook vectors")
	for _, vector := range contract.Vectors {
		header := http.Header{}
		header.Set("Tembuilder-Timestamp", vector.Timestamp)
		header.Set("Tembuilder-Signature", vector.Signature)
		_, err := tembuilder.VerifyWebhook([]byte(vector.Body), header, contract.Secret, tembuilder.VerifyOptions{Now: time.Unix(vector.Now, 0)})
		check((err == nil) == vector.Valid, "%s: err=%v", vector.Name, err)
	}
}

func live(ctx context.Context) {
	client := must(tembuilder.New())

	step("account")
	must(client.Account.Get(ctx))

	step("template detail and input contract")
	template := must(client.Templates.Get(ctx, os.Getenv("TEMBUILDER_SMOKE_TEMPLATE"), tembuilder.GetTemplateParams{}))
	check(len(template.PublishedVersions) > 0, "smoke template has no published version")
	version := template.PublishedVersions[len(template.PublishedVersions)-1]
	detail := must(client.Templates.Get(ctx, template.Id.String(), tembuilder.GetTemplateParams{Version: tembuilder.Ptr(version)}))
	check(detail.Input.Version == version, "input version %d != %d", detail.Input.Version, version)

	step("template list contains it")
	found := false
	for item, err := range client.Templates.All(ctx, tembuilder.ListTemplatesParams{Search: tembuilder.Ptr(template.Slug)}) {
		must(item, err)
		found = found || item.Id == template.Id
	}
	check(found, "template list does not contain the smoke template")

	step("render, wait and download")
	parameters := detail.Input.ExampleParameters
	status := must(client.Renders.CreateAndWait(ctx, tembuilder.RenderRequest{
		TemplateId: template.Id,
		Version:    tembuilder.Ptr(version),
		Parameters: &parameters,
	}, tembuilder.WaitOptions{PollInterval: 2 * time.Second, Timeout: 3 * time.Minute}))
	check(status.FileUrl != nil && strings.HasPrefix(*status.FileUrl, "http"), "status has no signed file_url")

	step("download from the signed file_url, then by id through the API")
	signed := must(client.Renders.DownloadFrom(ctx, status))
	check(bytes.HasPrefix(signed.Content, []byte("%PDF-")), "signed download is not a PDF")
	viaAPI := must(client.Renders.Download(ctx, status.RenderId.String()))
	check(bytes.Equal(viaAPI.Content, signed.Content) && viaAPI.Filename == signed.Filename, "API download differs from the signed download")

	step("render log contains it")
	page := must(client.Renders.List(ctx, tembuilder.ListRendersParams{TemplateId: &template.Id, PerPage: tembuilder.Ptr(int32(20))}))
	check(slices.ContainsFunc(page.Data, func(render tembuilder.Render) bool { return render.Id == status.RenderId }), "render log does not contain the render")

	if os.Getenv("TEMBUILDER_PARAMETER_TEMPLATE") != "" {
		liveParameters(ctx, client)
	} else {
		step("parameter scenarios: skipped (TEMBUILDER_PARAMETER_TEMPLATE not set)")
	}

	step("typed errors: unknown template is 404, bad key is 401")
	var apiErr *tembuilder.APIError
	_, err := client.Templates.Get(ctx, "e2e-template-that-does-not-exist", tembuilder.GetTemplateParams{})
	check(errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusNotFound, "unknown template: %v", err)
	bad := must(tembuilder.New(tembuilder.WithAPIKey("invalid")))
	_, err = bad.Account.Get(ctx)
	check(errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusUnauthorized && apiErr.Code == "COMMON_UNAUTHENTICATED", "bad key: %v", err)
}

// liveParameters renders the imported e2e/parameter-template with every
// parameter type and with each accepted shape, and checks that every rejected
// shape fails admission with 400 COMMON_VALIDATION naming the bad value.
// pdfText is the PDF's text layer (poppler's pdftotext), whitespace collapsed:
// it proves the document shows what the request sent, not only that a PDF
// came back.
func pdfText(file *tembuilder.RenderFile) string {
	command := exec.Command("pdftotext", "-enc", "UTF-8", "-", "-")
	command.Stdin = bytes.NewReader(file.Content)
	return strings.Join(strings.Fields(string(must(command.Output()))), " ")
}

func liveParameters(ctx context.Context, client *tembuilder.Client) {
	type scenario struct {
		Name       string         `json:"name"`
		Parameters map[string]any `json:"parameters"`
		Detail     string         `json:"detail"`
	}
	var cases struct {
		Valid     map[string]any `json:"valid"`
		ValidText []string       `json:"valid_text"`
		Accepted  []scenario     `json:"accepted"`
		Rejected  []scenario     `json:"rejected"`
	}
	check(json.Unmarshal(must(os.ReadFile(os.Getenv("PARAMETER_CASES"))), &cases) == nil, "parameter cases are not JSON")
	template := must(client.Templates.Get(ctx, os.Getenv("TEMBUILDER_PARAMETER_TEMPLATE"), tembuilder.GetTemplateParams{}))
	check(len(template.PublishedVersions) > 0, "parameter template has no published version")
	version := tembuilder.Ptr(template.PublishedVersions[len(template.PublishedVersions)-1])
	wait := tembuilder.WaitOptions{PollInterval: 2 * time.Second, Timeout: 3 * time.Minute}
	render := func(parameters map[string]any) (*tembuilder.RenderStatus, error) {
		return client.Renders.CreateAndWait(ctx, tembuilder.RenderRequest{TemplateId: template.Id, Version: version, Parameters: &parameters}, wait)
	}

	step("every parameter type renders exactly as sent (text, number, boolean, array, nested object)")
	validText := pdfText(must(client.Renders.DownloadFrom(ctx, must(render(cases.Valid)))))
	for _, line := range cases.ValidText {
		check(strings.Contains(validText, line), "PDF text is missing %s: %s", line, validText)
	}
	for _, tc := range cases.Accepted {
		step(tc.Name)
		status := must(render(tc.Parameters))
		check(bytes.HasPrefix(must(client.Renders.DownloadFrom(ctx, status)).Content, []byte("%PDF-")), "%s: not a PDF", tc.Name)
	}
	for _, tc := range cases.Rejected {
		step("rejected: " + tc.Name)
		_, err := render(tc.Parameters)
		var apiErr *tembuilder.APIError
		check(errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusBadRequest && apiErr.Code == "COMMON_VALIDATION" && slices.Contains(apiErr.Details, tc.Detail),
			"%s: got %v, want 400 COMMON_VALIDATION with %q", tc.Name, err, tc.Detail)
	}

	// These apps also run published SDK versions, so they check the PDF, not
	// status fields an older SDK may not have (the contract cases cover those).
	// e2e/parameter-template publishes versions 1 and 2, each with the variants
	// Base and Marked; the PDF prints both as `version=[N] variant=[...]`.
	if !slices.Contains(template.PublishedVersions, 1) || *version < 2 {
		step("version and variant scenarios: skipped (re-import e2e/parameter-template, publish v1 and v2)")
		return
	}
	renderRequest := func(request tembuilder.RenderRequest) (*tembuilder.RenderStatus, error) {
		request.TemplateId, request.Parameters = template.Id, &cases.Valid
		return client.Renders.CreateAndWait(ctx, request, wait)
	}

	step("omitted version and variant render the newest published version, base variant")
	latest := must(renderRequest(tembuilder.RenderRequest{}))
	check(strings.Contains(pdfText(must(client.Renders.DownloadFrom(ctx, latest))), fmt.Sprintf("version=[%d] variant=[base]", *version)), "latest render is not version %d, base", *version)

	step("an explicit version and variant render exactly those")
	pinned := must(renderRequest(tembuilder.RenderRequest{Version: tembuilder.Ptr[int32](1), Variant: tembuilder.Ptr("Marked")}))
	check(strings.Contains(pdfText(must(client.Renders.DownloadFrom(ctx, pinned))), "version=[1] variant=[marked]"), "pinned render is not version 1, Marked")

	step("rejected: a variant the version does not declare")
	_, err := client.Renders.Create(ctx, tembuilder.RenderRequest{TemplateId: template.Id, Version: tembuilder.Ptr[int32](1), Variant: tembuilder.Ptr("marked"), Parameters: &cases.Valid})
	var apiErr *tembuilder.APIError
	check(errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusBadRequest && apiErr.Code == "COMMON_VALIDATION" &&
		slices.ContainsFunc(apiErr.Details, func(detail string) bool { return strings.HasPrefix(detail, `variant: "marked"`) }),
		"unknown variant: got %v, want 400 COMMON_VALIDATION", err)
}

func main() {
	offline()
	for _, name := range []string{"TEMBUILDER_API_KEY", "TEMBUILDER_BASE_URL", "TEMBUILDER_SMOKE_TEMPLATE"} {
		if os.Getenv(name) == "" {
			check(os.Getenv("REQUIRE_LIVE") != "1", "REQUIRE_LIVE=1 but %s is not set", name)
			fmt.Println("live API: skipped (TEMBUILDER_API_KEY, TEMBUILDER_BASE_URL, TEMBUILDER_SMOKE_TEMPLATE not set)")
			fmt.Println("go e2e ok")
			return
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	live(ctx)
	fmt.Println("go e2e ok (live)")
}

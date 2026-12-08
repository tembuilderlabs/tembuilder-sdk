from http import HTTPStatus
from typing import Any

import httpx

from ... import errors
from ...client import AuthenticatedClient, Client
from ...models.error import Error
from ...models.render_queued import RenderQueued
from ...models.render_request import RenderRequest
from ...types import Response


def _get_kwargs(
    *,
    body: RenderRequest,
) -> dict[str, Any]:
    headers: dict[str, Any] = {}

    _kwargs: dict[str, Any] = {
        "method": "post",
        "url": "/v1/pdf/render",
    }

    _kwargs["json"] = body.to_dict()

    headers["Content-Type"] = "application/json"

    _kwargs["headers"] = headers
    return _kwargs


def _parse_response(*, client: AuthenticatedClient | Client, response: httpx.Response) -> Error | RenderQueued | None:
    if response.status_code == 202:
        response_202 = RenderQueued.from_dict(response.json())

        return response_202

    if response.status_code == 400:
        response_400 = Error.from_dict(response.json())

        return response_400

    if response.status_code == 401:
        response_401 = Error.from_dict(response.json())

        return response_401

    if response.status_code == 403:
        response_403 = Error.from_dict(response.json())

        return response_403

    if response.status_code == 404:
        response_404 = Error.from_dict(response.json())

        return response_404

    if response.status_code == 500:
        response_500 = Error.from_dict(response.json())

        return response_500

    if response.status_code == 503:
        response_503 = Error.from_dict(response.json())

        return response_503

    if client.raise_on_unexpected_status:
        raise errors.UnexpectedStatus(response.status_code, response.content)
    else:
        return None


def _build_response(
    *, client: AuthenticatedClient | Client, response: httpx.Response
) -> Response[Error | RenderQueued]:
    return Response(
        status_code=HTTPStatus(response.status_code),
        content=response.content,
        headers=response.headers,
        parsed=_parse_response(client=client, response=response),
    )


def sync_detailed(
    *,
    client: AuthenticatedClient | Client,
    body: RenderRequest,
) -> Response[Error | RenderQueued]:
    """Queue a PDF render

     Queues a durable render of a published template version and returns
    immediately. Accepted jobs freeze their validated parameters and selected source
    revision, so later template edits do not change a queued document.
    `202` means the job was accepted, not that a PDF exists
    or that quota was consumed. Poll `status_url` with a delay and a
    bounded deadline; a `404` right after acceptance is transitional.
    `parameters` are checked against the version before the job is
    queued: a missing required parameter or a wrongly typed value returns
    `400`, and undeclared parameters are dropped.
    Requires the `template:render` scope.

    Args:
        body (RenderRequest):

    Raises:
        errors.UnexpectedStatus: If the server returns an undocumented status code and Client.raise_on_unexpected_status is True.
        httpx.TimeoutException: If the request takes longer than Client.timeout.

    Returns:
        Response[Error | RenderQueued]
    """

    kwargs = _get_kwargs(
        body=body,
    )

    response = client.get_httpx_client().request(
        **kwargs,
    )

    return _build_response(client=client, response=response)


def sync(
    *,
    client: AuthenticatedClient | Client,
    body: RenderRequest,
) -> Error | RenderQueued | None:
    """Queue a PDF render

     Queues a durable render of a published template version and returns
    immediately. Accepted jobs freeze their validated parameters and selected source
    revision, so later template edits do not change a queued document.
    `202` means the job was accepted, not that a PDF exists
    or that quota was consumed. Poll `status_url` with a delay and a
    bounded deadline; a `404` right after acceptance is transitional.
    `parameters` are checked against the version before the job is
    queued: a missing required parameter or a wrongly typed value returns
    `400`, and undeclared parameters are dropped.
    Requires the `template:render` scope.

    Args:
        body (RenderRequest):

    Raises:
        errors.UnexpectedStatus: If the server returns an undocumented status code and Client.raise_on_unexpected_status is True.
        httpx.TimeoutException: If the request takes longer than Client.timeout.

    Returns:
        Error | RenderQueued
    """

    return sync_detailed(
        client=client,
        body=body,
    ).parsed


async def asyncio_detailed(
    *,
    client: AuthenticatedClient | Client,
    body: RenderRequest,
) -> Response[Error | RenderQueued]:
    """Queue a PDF render

     Queues a durable render of a published template version and returns
    immediately. Accepted jobs freeze their validated parameters and selected source
    revision, so later template edits do not change a queued document.
    `202` means the job was accepted, not that a PDF exists
    or that quota was consumed. Poll `status_url` with a delay and a
    bounded deadline; a `404` right after acceptance is transitional.
    `parameters` are checked against the version before the job is
    queued: a missing required parameter or a wrongly typed value returns
    `400`, and undeclared parameters are dropped.
    Requires the `template:render` scope.

    Args:
        body (RenderRequest):

    Raises:
        errors.UnexpectedStatus: If the server returns an undocumented status code and Client.raise_on_unexpected_status is True.
        httpx.TimeoutException: If the request takes longer than Client.timeout.

    Returns:
        Response[Error | RenderQueued]
    """

    kwargs = _get_kwargs(
        body=body,
    )

    response = await client.get_async_httpx_client().request(**kwargs)

    return _build_response(client=client, response=response)


async def asyncio(
    *,
    client: AuthenticatedClient | Client,
    body: RenderRequest,
) -> Error | RenderQueued | None:
    """Queue a PDF render

     Queues a durable render of a published template version and returns
    immediately. Accepted jobs freeze their validated parameters and selected source
    revision, so later template edits do not change a queued document.
    `202` means the job was accepted, not that a PDF exists
    or that quota was consumed. Poll `status_url` with a delay and a
    bounded deadline; a `404` right after acceptance is transitional.
    `parameters` are checked against the version before the job is
    queued: a missing required parameter or a wrongly typed value returns
    `400`, and undeclared parameters are dropped.
    Requires the `template:render` scope.

    Args:
        body (RenderRequest):

    Raises:
        errors.UnexpectedStatus: If the server returns an undocumented status code and Client.raise_on_unexpected_status is True.
        httpx.TimeoutException: If the request takes longer than Client.timeout.

    Returns:
        Error | RenderQueued
    """

    return (
        await asyncio_detailed(
            client=client,
            body=body,
        )
    ).parsed

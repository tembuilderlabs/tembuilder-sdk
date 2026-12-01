from http import HTTPStatus
from typing import Any
from urllib.parse import quote

import httpx

from ... import errors
from ...client import AuthenticatedClient, Client
from ...models.error import Error
from ...models.render_status import RenderStatus
from ...types import Response


def _get_kwargs(
    render_id: str,
) -> dict[str, Any]:

    _kwargs: dict[str, Any] = {
        "method": "get",
        "url": "/v1/renders/{render_id}".format(
            render_id=quote(str(render_id), safe=""),
        ),
    }

    return _kwargs


def _parse_response(*, client: AuthenticatedClient | Client, response: httpx.Response) -> Error | RenderStatus | None:
    if response.status_code == 200:
        response_200 = RenderStatus.from_dict(response.json())

        return response_200

    if response.status_code == 401:
        response_401 = Error.from_dict(response.json())

        return response_401

    if response.status_code == 403:
        response_403 = Error.from_dict(response.json())

        return response_403

    if response.status_code == 404:
        response_404 = Error.from_dict(response.json())

        return response_404

    if client.raise_on_unexpected_status:
        raise errors.UnexpectedStatus(response.status_code, response.content)
    else:
        return None


def _build_response(
    *, client: AuthenticatedClient | Client, response: httpx.Response
) -> Response[Error | RenderStatus]:
    return Response(
        status_code=HTTPStatus(response.status_code),
        content=response.content,
        headers=response.headers,
        parsed=_parse_response(client=client, response=response),
    )


def sync_detailed(
    render_id: str,
    *,
    client: AuthenticatedClient | Client,
) -> Response[Error | RenderStatus]:
    """Get a render's status

     Returns the lifecycle state of a render. `pending` is still
    processing; `success`, `failed` and `quota_exceeded` are terminal.
    Immediately after `202` this can briefly return `404` while the job
    row is created — retry the same ID with a short delay.

    Once the render succeeded, `file_url` is a signed link that serves
    the PDF directly from storage for 15 minutes (`file_url_expires_at`).
    Fetch it without the API key — it carries its own signature — and
    call this endpoint again for a fresh link after it expires.
    `download_url` serves the same file through the API.
    Requires the `template:render` scope.

    Args:
        render_id (str):

    Raises:
        errors.UnexpectedStatus: If the server returns an undocumented status code and Client.raise_on_unexpected_status is True.
        httpx.TimeoutException: If the request takes longer than Client.timeout.

    Returns:
        Response[Error | RenderStatus]
    """

    kwargs = _get_kwargs(
        render_id=render_id,
    )

    response = client.get_httpx_client().request(
        **kwargs,
    )

    return _build_response(client=client, response=response)


def sync(
    render_id: str,
    *,
    client: AuthenticatedClient | Client,
) -> Error | RenderStatus | None:
    """Get a render's status

     Returns the lifecycle state of a render. `pending` is still
    processing; `success`, `failed` and `quota_exceeded` are terminal.
    Immediately after `202` this can briefly return `404` while the job
    row is created — retry the same ID with a short delay.

    Once the render succeeded, `file_url` is a signed link that serves
    the PDF directly from storage for 15 minutes (`file_url_expires_at`).
    Fetch it without the API key — it carries its own signature — and
    call this endpoint again for a fresh link after it expires.
    `download_url` serves the same file through the API.
    Requires the `template:render` scope.

    Args:
        render_id (str):

    Raises:
        errors.UnexpectedStatus: If the server returns an undocumented status code and Client.raise_on_unexpected_status is True.
        httpx.TimeoutException: If the request takes longer than Client.timeout.

    Returns:
        Error | RenderStatus
    """

    return sync_detailed(
        render_id=render_id,
        client=client,
    ).parsed


async def asyncio_detailed(
    render_id: str,
    *,
    client: AuthenticatedClient | Client,
) -> Response[Error | RenderStatus]:
    """Get a render's status

     Returns the lifecycle state of a render. `pending` is still
    processing; `success`, `failed` and `quota_exceeded` are terminal.
    Immediately after `202` this can briefly return `404` while the job
    row is created — retry the same ID with a short delay.

    Once the render succeeded, `file_url` is a signed link that serves
    the PDF directly from storage for 15 minutes (`file_url_expires_at`).
    Fetch it without the API key — it carries its own signature — and
    call this endpoint again for a fresh link after it expires.
    `download_url` serves the same file through the API.
    Requires the `template:render` scope.

    Args:
        render_id (str):

    Raises:
        errors.UnexpectedStatus: If the server returns an undocumented status code and Client.raise_on_unexpected_status is True.
        httpx.TimeoutException: If the request takes longer than Client.timeout.

    Returns:
        Response[Error | RenderStatus]
    """

    kwargs = _get_kwargs(
        render_id=render_id,
    )

    response = await client.get_async_httpx_client().request(**kwargs)

    return _build_response(client=client, response=response)


async def asyncio(
    render_id: str,
    *,
    client: AuthenticatedClient | Client,
) -> Error | RenderStatus | None:
    """Get a render's status

     Returns the lifecycle state of a render. `pending` is still
    processing; `success`, `failed` and `quota_exceeded` are terminal.
    Immediately after `202` this can briefly return `404` while the job
    row is created — retry the same ID with a short delay.

    Once the render succeeded, `file_url` is a signed link that serves
    the PDF directly from storage for 15 minutes (`file_url_expires_at`).
    Fetch it without the API key — it carries its own signature — and
    call this endpoint again for a fresh link after it expires.
    `download_url` serves the same file through the API.
    Requires the `template:render` scope.

    Args:
        render_id (str):

    Raises:
        errors.UnexpectedStatus: If the server returns an undocumented status code and Client.raise_on_unexpected_status is True.
        httpx.TimeoutException: If the request takes longer than Client.timeout.

    Returns:
        Error | RenderStatus
    """

    return (
        await asyncio_detailed(
            render_id=render_id,
            client=client,
        )
    ).parsed

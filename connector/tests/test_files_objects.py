"""Unit tests for the narrow MinIO object metadata/stream/cleanup seam."""

from __future__ import annotations

import hashlib
import time

import pytest

from chainlake_connector.files import objects


class FakeResponse:
    def __init__(self, chunks):
        self.chunks = chunks
        self.requested_chunk_size = None
        self.closed = False
        self.released = False

    def stream(self, chunk_size):
        self.requested_chunk_size = chunk_size
        yield from self.chunks

    def close(self):
        self.closed = True

    def release_conn(self):
        self.released = True


class FakeClient:
    def __init__(self, *, size=0, response=None, stat_error=None, remove_error=None):
        self.size = size
        self.response = response or FakeResponse([])
        self.stat_error = stat_error
        self.remove_error = remove_error
        self.stat_calls = []
        self.get_calls = []
        self.remove_calls = []

    def stat_object(self, bucket, key):
        self.stat_calls.append((bucket, key))
        if self.stat_error:
            raise self.stat_error
        return type("Stat", (), {"size": self.size})()

    def get_object(self, bucket, key):
        self.get_calls.append((bucket, key))
        return self.response

    def remove_object(self, bucket, key):
        self.remove_calls.append((bucket, key))
        if self.remove_error:
            raise self.remove_error


def test_streaming_digest_uses_fixed_chunks_and_closes_response():
    payload = b"first" + b"second" + b"third"
    response = FakeResponse([b"first", b"second", b"third"])
    client = FakeClient(size=len(payload), response=response)

    result = objects.stream_object_sha256("tenant-bucket", "derived/output.parquet", max_bytes=100, client=client)

    assert result.byte_size == len(payload)
    assert result.checksum_sha256 == hashlib.sha256(payload).hexdigest()
    assert response.requested_chunk_size == objects.OBJECT_STREAM_CHUNK_BYTES
    assert response.closed is True
    assert response.released is True
    assert client.stat_calls == [("tenant-bucket", "derived/output.parquet")]
    assert client.get_calls == [("tenant-bucket", "derived/output.parquet")]


def test_stat_size_cap_is_checked_before_streaming():
    client = FakeClient(size=101)

    with pytest.raises(objects.ObjectTooLargeError) as error:
        objects.stream_object_sha256("bucket", "key", max_bytes=100, client=client)

    assert error.value.size == 101
    assert client.get_calls == []


def test_expired_operation_deadline_does_not_start_object_reads():
    client = FakeClient(size=10)
    with pytest.raises(objects.ObjectTimeoutError):
        objects.stream_object_sha256(
            "bucket", "key", max_bytes=100, deadline=time.monotonic() - 1, client=client
        )
    assert client.stat_calls == []
    assert client.get_calls == []


def test_stream_size_cap_closes_response_when_actual_stream_exceeds_stat():
    response = FakeResponse([b"123456", b"789012"])
    client = FakeClient(size=10, response=response)

    with pytest.raises(objects.ObjectTooLargeError):
        objects.stream_object_sha256("bucket", "key", max_bytes=10, client=client)

    assert response.closed is True
    assert response.released is True


def test_missing_object_is_classified_without_exposing_sdk_error_text():
    secret_text = "access=private-secret endpoint=http://internal"
    error = RuntimeError(secret_text)
    error.status_code = 404
    client = FakeClient(stat_error=error)

    with pytest.raises(objects.ObjectNotFoundError) as raised:
        objects.stat_object("bucket", "missing", client=client)

    assert "private-secret" not in str(raised.value)
    assert "internal" not in str(raised.value)


def test_cleanup_removes_only_the_exact_requested_key():
    client = FakeClient()
    objects.remove_object("tenant-bucket", "derived/org/data.parquet", client=client)
    assert client.remove_calls == [("tenant-bucket", "derived/org/data.parquet")]


def test_cleanup_failure_is_sanitized():
    client = FakeClient(remove_error=RuntimeError("private-secret endpoint details"))
    with pytest.raises(objects.ObjectStoreError) as error:
        objects.remove_object("bucket", "derived/output.parquet", client=client)
    assert error.value.failure_type == "RuntimeError"
    assert "private-secret" not in str(error.value)


def test_stat_respects_operation_deadline_before_network_call():
    client = FakeClient(size=10)
    with pytest.raises(objects.ObjectTimeoutError):
        objects.stat_object("bucket", "key", deadline=time.monotonic() - 1, client=client)
    assert client.stat_calls == []


def test_stat_rechecks_deadline_after_metadata_request():
    class SlowClient(FakeClient):
        def stat_object(self, bucket, key):
            time.sleep(0.02)
            return super().stat_object(bucket, key)

    client = SlowClient(size=10)
    with pytest.raises(objects.ObjectTimeoutError):
        objects.stat_object(
            "bucket", "key", deadline=time.monotonic() + 0.005, client=client
        )
    assert client.stat_calls == [("bucket", "key")]


def test_client_uses_resolved_environment_config_without_leaking_it(monkeypatch):
    calls = []

    def fake_minio(endpoint, access_key, secret_key, *, secure, http_client):
        calls.append((endpoint, access_key, secret_key, secure, http_client))
        return object()

    monkeypatch.setattr(objects, "Minio", fake_minio)
    monkeypatch.setattr(
        objects,
        "resolve_s3_config",
        lambda: {
            "endpoint": "https://minio.internal:9000",
            "access_key": "access-secret",
            "secret_key": "private-secret",
        },
    )

    objects._new_client()
    assert calls[0][:4] == ("minio.internal:9000", "access-secret", "private-secret", True)

    monkeypatch.setattr(
        objects,
        "resolve_s3_config",
        lambda: (_ for _ in ()).throw(RuntimeError("private-secret")),
    )
    with pytest.raises(objects.ObjectStoreError) as raised:
        objects._new_client()
    assert "private-secret" not in str(raised.value)

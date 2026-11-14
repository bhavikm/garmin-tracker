"""Private R2 access for explicitly selected historical archives."""

import gzip
import hashlib
import json
import os
from pathlib import Path

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

from archive_io import private_write


class R2:
    def __init__(self):
        account = os.environ["R2_ACCOUNT_ID"]
        self.bucket = os.environ["R2_BUCKET"]
        self.client = boto3.client(
            "s3",
            endpoint_url=f"https://{account}.r2.cloudflarestorage.com",
            aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"],
            aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"],
            region_name="auto",
            config=Config(
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
                retries={"max_attempts": 3, "mode": "standard"},
                connect_timeout=20,
                read_timeout=90,
            ),
        )

    def get(self, key):
        try:
            response = self.client.get_object(Bucket=self.bucket, Key=key)
            return response["Body"].read(), response["ETag"]
        except ClientError as exc:
            if exc.response["Error"]["Code"] in ("NoSuchKey", "404"):
                return None, None
            raise

    def put(self, key, content, **kwargs):
        self.client.put_object(Bucket=self.bucket, Key=key, Body=content, **kwargs)

    def restore(self, root):
        content, etag = self.get("state/latest.json")
        if content is None:
            raise RuntimeError("Legacy checkpoint state/latest.json is missing from this bucket")
        manifest = json.loads(content)
        db, _ = self.get(manifest["snapshot"])
        if db is None or hashlib.sha256(db).hexdigest() != manifest["sha256"]:
            raise RuntimeError("Cloud snapshot missing or checksum mismatch")
        private_write(Path(root) / "analysis.sqlite", gzip.decompress(db))
        return manifest, etag

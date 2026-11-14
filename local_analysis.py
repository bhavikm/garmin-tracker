"""Refresh a Personal API archive and prepare local report evidence without cloud writes."""

import argparse
import logging
import os
import sys
from datetime import UTC, datetime
from pathlib import Path

from archive_io import encode, local_lock, private_write
from personal_report import evidence as personal_evidence
from personal_report import read_model
from personal_sync import load_credentials, sync_archive
from report_metrics import TZ

PROJECT = Path(__file__).resolve().parent


def main():
    os.umask(0o077)
    logging.disable(logging.CRITICAL)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("refresh", "daily", "weekly"))
    parser.add_argument("--personal-config", type=Path, help="Pull this Cloudflare archive first")
    parser.add_argument(
        "--personal-root",
        type=Path,
        help="Local archive (default: data/personal, or data/personal-cloud for cloud pulls)",
    )
    parser.add_argument("--credentials-file", type=Path, help="Private read-only cloud credentials")
    args = parser.parse_args()
    if args.credentials_file and not args.personal_config:
        parser.error("--credentials-file requires --personal-config")
    archive = args.personal_root or PROJECT / "data" / (
        "personal-cloud" if args.personal_config else "personal"
    )
    if not archive.resolve().is_relative_to((PROJECT / "data").resolve()):
        parser.error("Analysis archive must remain under data/")
    root = PROJECT / "data/local-personal"
    now = datetime.now(UTC)
    with local_lock(root):
        downloaded = False
        if args.personal_config:
            if args.credentials_file:
                load_credentials(args.credentials_file)
            counts = sync_archive("pull", archive, args.personal_config)
            downloaded = any(counts.values())
        metadata = read_model(archive, now, TZ)
        metadata["downloaded"] = downloaded
        private_write(root / "current.json", (encode(metadata) + "\n").encode())
        link = root / "analysis.sqlite.next"
        link.unlink(missing_ok=True)
        link.symlink_to(Path(metadata["database"]))
        link.replace(root / "analysis.sqlite")
        output = {
            "database": str(root / "analysis.sqlite"),
            "downloaded": downloaded,
            "source": "personal_api",
            "cloud_last_success_at": metadata["manifest"].get("last_success_at"),
            "history_included": bool(metadata.get("history")),
        }
        if args.command != "refresh":
            evidence = personal_evidence(archive, args.command, now, TZ, metadata)
            path = (
                PROJECT
                / "data/reports"
                / args.command
                / (f"{evidence['target_end']}-{now.strftime('%Y%m%dT%H%M%S%fZ')}.json")
            )
            private_write(path, (encode(evidence) + "\n").encode())
            output.update(
                evidence_file=str(path),
                warnings=evidence["warnings"],
                target_start=evidence["target_start"],
                target_end=evidence["target_end"],
            )
        print(encode(output))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001 - redact credentials from upstream errors
        print(
            f"Local refresh/report failed: {type(exc).__name__}. Previous cache retained; "
            "do not describe it as fresh. No secrets logged.",
            file=sys.stderr,
        )
        raise SystemExit(1) from None

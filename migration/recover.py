"""Recover a historical R2 checkpoint or import FIT files locally; no collection."""

import argparse
import logging
import os
import sys
from pathlib import Path

from dotenv import load_dotenv

from archive_io import encode, local_lock
from migration.archive import Archive
from migration.storage import R2


def main():
    os.umask(0o077)
    load_dotenv(Path(__file__).resolve().parents[1] / ".env")
    logging.disable(logging.CRITICAL)  # Third-party debug logs can contain credentials/data.
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=Path(os.getenv("DATA_DIR", "data")))
    sub = parser.add_subparsers(dest="command", required=True)
    importer = sub.add_parser("import-fit", help="Import a wellness/activity FIT or ZIP locally")
    importer.add_argument("path", type=Path)
    sub.add_parser("pull", help="Recover a legacy R2 checkpoint into a fresh local directory")
    sub.add_parser("status")
    args = parser.parse_args()
    root = args.data_dir.resolve()
    with local_lock(root):
        if args.command == "pull":
            if (root / "analysis.sqlite").exists():
                raise RuntimeError("Use a fresh --data-dir to avoid overwriting local work")
            manifest, _ = R2().restore(root)
            print(
                encode(
                    {
                        "snapshot": manifest["snapshot"],
                        "last_success_at": manifest["last_success_at"],
                    }
                )
            )
            return 0
        archive = Archive(root)
        try:
            if args.command == "import-fit":
                count = archive.import_bytes(args.path.read_bytes(), args.path.name)
                print(encode({"new_fit_messages": count}))
            elif args.command == "status":
                print(
                    encode(
                        {
                            "fit_files": archive.db.execute(
                                "SELECT count(*) FROM fit_files"
                            ).fetchone()[0],
                            "fit_messages": archive.db.execute(
                                "SELECT count(*) FROM fit_messages"
                            ).fetchone()[0],
                            "records_by_kind": dict(
                                archive.db.execute(
                                    "SELECT kind,count(*) FROM records GROUP BY kind"
                                )
                            ),
                            "history_start": archive.setting("history_start"),
                            "last_run": archive.db.execute(
                                "SELECT report FROM runs ORDER BY started_at DESC LIMIT 1"
                            ).fetchone(),
                        }
                    )
                )
        finally:
            archive.db.close()
        return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:  # noqa: BLE001 - never expose credentials from upstream errors
        # Deliberately avoid printing third-party exception bodies (tokens/account data).
        print(
            f"Stopped: {type(exc).__name__}. Check the selected archive and configuration; no secrets logged.",
            file=sys.stderr,
        )
        raise SystemExit(1) from None

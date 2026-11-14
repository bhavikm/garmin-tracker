"""Create the local private configuration without printing secrets."""

from pathlib import Path

from archive_io import private_write

path = Path(".env")
if path.exists():
    raise SystemExit(".env already exists; leaving it unchanged.")
private_write(path, Path(__file__).with_name(".env.example").read_bytes())
print("Created private .env. Add the settings needed for your local tools.")

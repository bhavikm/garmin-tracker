"""Create the local private configuration without printing secrets."""

from pathlib import Path

from cryptography.fernet import Fernet

from tracker import private_write

path = Path(".env")
if path.exists():
    raise SystemExit(".env already exists; leaving it unchanged.")
content = (
    Path(".env.example")
    .read_text()
    .replace(
        "TOKEN_ENCRYPTION_KEY=\n", "TOKEN_ENCRYPTION_KEY=" + Fernet.generate_key().decode() + "\n"
    )
)
private_write(path, content.encode())
print("Created private .env with an encryption key. Add your R2 settings locally.")

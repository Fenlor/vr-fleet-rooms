#!/usr/bin/env python3
"""Print SQL that creates the vrfleet role and database on a local Postgres, using the password
from .env (so it never lives in a committed file). Run it as a superuser:

  python scripts/local-db-setup.py | psql -U postgres -h 127.0.0.1

psql asks for the postgres superuser password. Safe to re-run: it only updates the role's password.
"""
import re
from pathlib import Path

env = Path(__file__).resolve().parent.parent / ".env"
values = dict(
    line.split("=", 1) for line in env.read_text().splitlines() if "=" in line and not line.startswith("#")
)
pw = values["POSTGRES_PASSWORD"].strip()
if not re.fullmatch(r"[A-Za-z0-9_\-]+", pw):
    raise SystemExit("POSTGRES_PASSWORD must be letters, digits, - or _ for this script")

print(f"""\\set ON_ERROR_STOP on
SELECT 'CREATE ROLE vrfleet LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'vrfleet') \\gexec
ALTER ROLE vrfleet WITH LOGIN PASSWORD '{pw}';
SELECT 'CREATE DATABASE vrfleet OWNER vrfleet' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'vrfleet') \\gexec
\\echo vrfleet role and database ready""")

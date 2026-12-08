#!/usr/bin/env python3
"""Check publishable tracked files without printing suspected sensitive values.

This is a guardrail, not an exhaustive secret detector or a Git-history audit.
"""
import ipaddress
import pathlib
import re
import subprocess
import sys

root = pathlib.Path(__file__).resolve().parents[1]
paths = subprocess.check_output(['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], cwd=root).decode().split('\0')
rules = {
    'private key': re.compile(r'-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----'),
    'provider token': re.compile(r'(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-(?:proj-)?[A-Za-z0-9_-]{30,}|AKIA[A-Z0-9]{16})'),
    'personal home path': re.compile(r'/[U]sers/[^/\s]+|/[h]ome/(?!runner(?:/|\b))[^/\s]+'),
}
findings = []
for name in sorted(set(filter(None, paths))):
    path = root / name
    if not path.is_file():
        continue
    if (path.name.startswith('.env') and path.name != '.env.example') or path.suffix in {'.db', '.sqlite', '.sqlite3', '.pem', '.key'}:
        findings.append((name, 0, 'sensitive file type'))
    for number, line in enumerate(path.read_text(errors='replace').splitlines(), 1):
        for label, pattern in rules.items():
            if pattern.search(line):
                findings.append((name, number, label))
        for match in re.finditer(r'\b(?:\d{1,3}\.){3}\d{1,3}\b', line):
            try:
                address = ipaddress.ip_address(match.group())
                if address.is_global:
                    findings.append((name, number, 'public IP literal; review necessity'))
            except ValueError:
                pass
for name, number, label in findings:
    print(f'{name}:{number}: {label} (value omitted)')
print(f'Public-file checks: {len(findings)} finding(s); review history and commit identity separately.')
sys.exit(bool(findings))

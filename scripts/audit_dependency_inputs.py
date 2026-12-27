"""Query public OSV records for this interpreter and a locked Rust graph.

This inventories inputs, not a packaged binary. It never installs dependencies.
Any advisory fails, except RustSec notices that only mark a crate unmaintained:
those are recorded in the report and printed, since no fixed version exists.
ACCEPTED lists the few others, each by advisory, package and exact version.
"""
import argparse
import datetime
import hashlib
import importlib.metadata
import json
from pathlib import Path
import tomllib
import urllib.request

# zbus before 6.9.0: a message with an unknown header field can cut the program
# off from D-Bus. Linux only, availability only, and the sender needs access to
# the user's bus. keyring 2 pins zbus 3, and the current Tauri notification and
# single-instance plugins pin zbus 5, which has no fixed release. Remove each
# entry when its dependency moves to zbus 6.9 or later.
ACCEPTED = {('RUSTSEC-2026-0724', 'zbus', '3.15.2'), ('RUSTSEC-2026-0724', 'zbus', '5.19.0')}


def accepted(package, advisory):
    return (advisory['id'], package['package']['name'], package['version']) in ACCEPTED


def informational(record):
    """The RustSec informational kind ('unmaintained', 'unsound', ...), or None for a vulnerability."""
    kinds = {(affected.get('database_specific') or {}).get('informational') for affected in record.get('affected', [])}
    return kinds.pop() if len(kinds) == 1 else None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cargo-lock', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    queries, excluded = [], []
    for dist in importlib.metadata.distributions():
        name = dist.metadata['Name']
        if name.lower().replace('_', '-') == 'proxion-messenger-core':
            excluded.append({'name': name, 'reason': 'local project, not a published dependency'})
        else:
            queries.append({'package': {'ecosystem': 'PyPI', 'name': name}, 'version': dist.version})
    lock_bytes = args.cargo_lock.read_bytes()
    for package in tomllib.loads(lock_bytes.decode())['package']:
        if package.get('source', '').startswith('registry+'):
            queries.append({'package': {'ecosystem': 'crates.io', 'name': package['name']}, 'version': package['version']})
        else:
            excluded.append({'name': package['name'], 'reason': 'non-registry source requires separate review'})
    queries.sort(key=lambda item: (item['package']['ecosystem'], item['package']['name'], item['version']))
    report = {'checked_at': datetime.datetime.now(datetime.timezone.utc).isoformat(),
        'scope': 'installed Python environment and all registry packages in Cargo.lock, not release binaries',
        'cargo_lock_sha256': hashlib.sha256(lock_bytes).hexdigest(), 'source': 'https://api.osv.dev/v1/querybatch',
        'complete': False, 'excluded': excluded, 'packages': [], 'errors': []}
    try:
        for start in range(0, len(queries), 150):
            batch = queries[start:start + 150]
            request = urllib.request.Request(report['source'], data=json.dumps({'queries': batch}).encode(), headers={'Content-Type': 'application/json'})
            with urllib.request.urlopen(request, timeout=45) as response:
                results = json.load(response)['results']
            if len(results) != len(batch): raise ValueError('OSV result count mismatch')
            for query, result in zip(batch, results):
                row = {**query, 'advisories': result.get('vulns', []), 'complete': not result.get('next_page_token')}
                report['packages'].append(row)
                if not row['complete']: report['errors'].append(f"Pagination required: {query['package']['name']}")
        details = {}
        for package in report['packages']:
            for advisory in package['advisories']:
                if advisory['id'] not in details:
                    with urllib.request.urlopen(f"https://api.osv.dev/v1/vulns/{advisory['id']}", timeout=45) as response:
                        details[advisory['id']] = json.load(response)
                advisory['informational'] = informational(details[advisory['id']])
        report['complete'] = not report['errors']
    except Exception as error:
        report['errors'].append(str(error))
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, indent=2) + '\n')
    affected = [package for package in report['packages']
        if any(advisory.get('informational') != 'unmaintained' and not accepted(package, advisory)
               for advisory in package['advisories'])]
    excepted = [package for package in report['packages'] if package not in affected
        and any(accepted(package, advisory) for advisory in package['advisories'])]
    unmaintained = [package for package in report['packages']
        if package['advisories'] and package not in affected and package not in excepted]
    print(f"Queried {len(report['packages'])}/{len(queries)} packages; {len(affected)} have advisory records; "
        f"{len(excepted)} are accepted exceptions; "
        f"{len(unmaintained)} are only marked unmaintained; complete={report['complete']}.")
    for package in affected + excepted + unmaintained:
        ids = ', '.join(advisory['id'] for advisory in package['advisories'])
        print(f"  {package['package']['name']} {package['version']}: {ids}")
    if not report['complete']: raise SystemExit(2)
    if affected: raise SystemExit(1)


if __name__ == '__main__':
    main()

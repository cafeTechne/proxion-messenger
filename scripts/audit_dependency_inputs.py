"""Query public OSV records for this interpreter and a locked Rust graph.

This inventories inputs, not a packaged binary. It never installs dependencies.
"""
import argparse
import datetime
import hashlib
import importlib.metadata
import json
from pathlib import Path
import tomllib
import urllib.request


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
        report['complete'] = not report['errors']
    except Exception as error:
        report['errors'].append(str(error))
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, indent=2) + '\n')
    affected = sum(bool(package['advisories']) for package in report['packages'])
    print(f"Queried {len(report['packages'])}/{len(queries)} packages; {affected} have advisory records; complete={report['complete']}.")
    if not report['complete']: raise SystemExit(2)
    if affected: raise SystemExit(1)


if __name__ == '__main__':
    main()

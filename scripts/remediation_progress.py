"""Persist the single-task remediation resume point without running task work."""
import argparse
import datetime
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LEDGER = ROOT / 'docs/remediation/PROGRESS.json'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=['start', 'action', 'verify', 'commit', 'external', 'defer'])
    parser.add_argument('task')
    parser.add_argument('note')
    args = parser.parse_args()
    data = json.loads(LEDGER.read_text())
    row = next(item for item in data['tasks'] if item['id'] == args.task)
    now = datetime.datetime.now(datetime.timezone.utc).isoformat()
    if args.operation == 'start':
        if data['active_task'] not in (None, args.task):
            raise SystemExit('Finish or explicitly park the active task first.')
        data['active_task'] = args.task
        row['state'] = 'active'
    elif args.operation == 'verify':
        row['state'] = 'focused_verified'
        row['validation'].append(args.note)
    elif args.operation == 'commit':
        row['implementation_commit'] = args.note
        row['state'] = 'committed_pending_final_acceptance'
        data['active_task'] = None
        data['last_completed'] = args.task
    elif args.operation == 'external':
        row['state'] = 'needs_external_evidence'
        data['active_task'] = None
    elif args.operation == 'defer':
        row['state'] = 'needs_design'
        data['active_task'] = None
    row['current_action'] = args.note
    row['updated_utc'] = now
    row.setdefault('events', []).append({'utc': now, 'operation': args.operation, 'note': args.note})
    temporary = LEDGER.with_suffix('.json.tmp')
    temporary.write_text(json.dumps(data, indent=2) + '\n')
    temporary.replace(LEDGER)
    plan = ROOT / row['plan']
    text = plan.read_text()
    first = text.index('Status: ')
    last = text.index('. Created', first)
    text = text[:first] + 'Status: ' + row['state'] + text[last:]
    marker = 'Not started. Resume from the first unchecked step. External evidence is never\nmarked complete from local fixtures alone.'
    text = text.replace(marker, 'Execution events below are the durable resume log. Focused verification is not final system or external signoff.')
    text += f'\n- {now}: {args.operation}: {args.note}\n'
    plan.write_text(text)
    print(f"{args.task}: {row['state']}: {args.note}")


if __name__ == '__main__':
    main()

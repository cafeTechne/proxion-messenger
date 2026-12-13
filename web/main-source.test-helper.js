// The app's event handling spans main.js and the events-*.js modules split out
// of its handleEvent. Source-level checks read them together.
import { readFileSync } from 'node:fs';

export const MAIN_SOURCES = ['main.js', 'events-calls-files.js', 'events-rooms.js', 'events-contacts.js', 'events-account.js', 'events-messages.js',
    'setup-call-settings.js', 'setup-sharing.js', 'setup-account-settings.js', 'setup-delegation.js'];

export function mainSource() {
    return MAIN_SOURCES.map(name => readFileSync(new URL('./' + name, import.meta.url), 'utf8')).join('\n');
}

// Run groups of browser smokes one after another and summarize.
//
//   node scripts/run-smokes.mjs ui cross-gateway     # what CI runs
//   node scripts/run-smokes.mjs pod-required         # required live-pod room journeys
//   node scripts/run-smokes.mjs all                  # every group, incl. pod + visual
//
// Each smoke starts its own gateway(s), so nothing needs to be running first.
// Exit 1 if any smoke fails. Output of a failing smoke is printed in full.
import { spawn } from 'child_process';
import { mkdirSync, appendFileSync } from 'node:fs';
import { resolve } from 'path';
import { fileURLToPath } from 'url';
import { terminateSmokeTree } from './smoke-process-tree.mjs';
import { SMOKE_SKIP_EXIT } from './smoke-status.mjs';

const WEB = resolve(fileURLToPath(new URL('..', import.meta.url)));

export const GROUPS = {
  // Single gateway: page boots clean, media path, core journey, rooms, a11y,
  // i18n, first-run setup and settings, the service worker deploy check, and
  // claiming a gateway that requires sign-in.
  ui: ['smoke_browser.mjs', 'smoke_direct_file_protocol.mjs', 'smoke_direct_file_session.mjs', 'smoke_stream_reload.mjs', 'smoke_room_share.mjs', 'smoke_photo_metadata.mjs', 'smoke_stun.mjs', 'smoke_turn.mjs', 'smoke_webrtc.mjs', 'smoke_journey.mjs', 'smoke_rooms.mjs', 'smoke_members_scope.mjs', 'smoke_voice_channel.mjs', 'smoke_media_context.mjs', 'smoke_reference_controls.mjs', 'smoke_a11y.mjs', 'smoke_mobile.mjs',
       'smoke_applock.mjs', 'smoke_keyboard.mjs', 'smoke_pseudo.mjs', 'smoke_firstrun.mjs', 'smoke_recovery.mjs', 'smoke_sw_update.mjs', 'smoke_shell_offline.mjs', 'shell-offline-bundle', 'smoke_notification_navigation.mjs', 'smoke_owner_claim.mjs'],
  // Two gateways talking to each other: friend requests, E2E DMs, reactions,
  // linked devices, calls, two tabs of one account.
  'cross-gateway': ['smoke_federation.mjs', 'smoke_contact_entry.mjs', 'smoke_dm_history.mjs', 'smoke_dm_reaction.mjs',
                    'smoke_call.mjs', 'smoke_pairing.mjs', 'smoke_tabs.mjs', 'smoke_native_direct_files.mjs', 'smoke_native_room_files.mjs', 'smoke_agent_room_e2e.mjs',
                    'smoke_dm_offline.mjs'],
  // Independent required native tiers, plus the full interaction gate.
  'native-references': ['native-references'],
  'pod-session': ['smoke_direct_file_ui.mjs', 'smoke_direct_file_dm.mjs', 'smoke_desktop_direct_dm.mjs', 'smoke_legacy_reshare.mjs', 'smoke_web_signedin.mjs', 'smoke_web_session.mjs', 'smoke_web_account.mjs', 'smoke_key_backup_restore.mjs', 'smoke_cross_mode_call.mjs', 'smoke_web_dm.mjs'],
  // The gateway-less web build against a local Solid server (fetched with npx).
  pod: ['smoke_direct_file_ui.mjs', 'smoke_direct_file_dm.mjs', 'smoke_desktop_direct_dm.mjs', 'smoke_legacy_reshare.mjs', 'smoke_web_nogw.mjs', 'smoke_web_signedin.mjs', 'smoke_web_join.mjs', 'smoke_web_join_link.mjs',
        'smoke_room_attachments.mjs', 'smoke_dm_attachments.mjs', 'smoke_asset_inventory.mjs', 'smoke_pod_storage.mjs', 'smoke_web_room_voice.mjs', 'smoke_web_dm.mjs', 'smoke_web_friends.mjs', 'smoke_pod_files.mjs', 'smoke_web_account.mjs', 'smoke_web_rooms.mjs', 'smoke_web_session.mjs',
        'smoke_cross_mode_dm.mjs', 'smoke_cross_mode_rooms.mjs', 'smoke_cross_mode_call.mjs', 'smoke_room_e2e.mjs'],
  // A required subset: never pass CI without exercising real pod membership.
  'pod-required': ['smoke_direct_file_ui.mjs', 'smoke_direct_file_dm.mjs', 'smoke_pod_storage.mjs', 'smoke_asset_inventory.mjs', 'smoke_web_room_voice.mjs', 'smoke_room_attachments.mjs', 'smoke_dm_attachments.mjs', 'smoke_web_rooms.mjs', 'smoke_web_friends.mjs', 'smoke_pod_files.mjs', 'smoke_cross_mode_rooms.mjs', 'smoke_web_join_link.mjs', 'smoke_room_e2e.mjs'],
  // ACP is a separate required target, never inferred from the default WAC pod.
  'pod-acp': ['smoke_direct_file_ui.mjs', 'smoke_direct_file_dm.mjs', 'smoke_pod_files.mjs', 'smoke_web_room_voice.mjs', 'smoke_pod_access.mjs', 'smoke_room_attachments.mjs', 'smoke_dm_attachments.mjs', 'smoke_cross_mode_dm.mjs', 'smoke_cross_mode_rooms.mjs'],
  // Pixel baselines depend on the machine's font rendering, so local only.
  visual: ['smoke_visual.mjs'],
};

export function selectGroups(names) {
  // The required subset is already covered by pod; don't run it twice for all.
  const wanted = names.includes('all') ? Object.keys(GROUPS).filter((g) => g !== 'pod-required') : names;
  if (!wanted.length || wanted.some((g) => !GROUPS[g])) throw new Error(
    `usage: run-smokes.mjs <group...>  groups: ${Object.keys(GROUPS).join(', ')}, all`);
  return [...new Set(wanted)];
}

const focusedFlags = ['CAPTION', 'REFERENCE', 'ACTION', 'NAV', 'FEEDBACK'];
export const SMOKE_PROFILES = Object.fromEntries([
  ['references', 12], ['transfers', 12], ['combined', 20],
].map(([tier, minutes]) => ['native-' + tier, {
  file: 'smoke_multidevice_dm.mjs', timeoutMs: minutes * 60000,
  marker: 'SMOKE TIER PASSED: native-' + tier,
  env: { PROXION_NATIVE_TIER: tier, ...Object.fromEntries(focusedFlags.map(flag => ['PROXION_NATIVE_' + flag + '_ONLY', ''])) },
}]));
// The offline shell check, run on the production bundle.
SMOKE_PROFILES['shell-offline-bundle'] = { file: 'smoke_shell_offline.mjs', timeoutMs: 5 * 60000,
  marker: 'SMOKE PASSED: production bundle boots offline in en and de with production CSP and HTTP cache disabled',
  env: { PROXION_SHELL_BUNDLE: '1' } };

const TIMEOUT_MS = 10 * 60 * 1000;   // the two-direction pod room smoke alone runs about 6 minutes
export function classifySmokeResult({ code, out = '', timedOut = false, error = null, signal = null }) {
  if (timedOut || error || signal || (code !== 0 && code !== SMOKE_SKIP_EXIT)) return 'failed';
  // Also recognize older self-skipping scripts, including partial-tier skips.
  if (code === SMOKE_SKIP_EXIT || /^\s*SMOKE SKIPPED\b/m.test(out)
      || /^\s*(?:[–-]\s*)?(?:Tier \d+ )?skipped:/im.test(out)) return 'skipped';
  return 'passed';
}

export function runSmoke(file, { required = false, spawnProcess = spawn, timeoutMs, env = process.env, terminate = terminateSmokeTree } = {}) {
  return new Promise((res) => {
    const profile = SMOKE_PROFILES[file];
    const budget = timeoutMs ?? profile?.timeoutMs ?? TIMEOUT_MS;
    const started = Date.now();
    let out = '';
    const logFile = env.PROXION_SMOKE_LOG_DIR ? resolve(env.PROXION_SMOKE_LOG_DIR, file.replace(/[^a-zA-Z0-9_.-]/g, '_') + '.log') : null;
    if (logFile) { mkdirSync(resolve(env.PROXION_SMOKE_LOG_DIR), { recursive: true }); appendFileSync(logFile, `\nSTART ${new Date().toISOString()} ${file} budget=${budget}ms\n`); }
    let logError = null;
    const persistLog = data => {
      if (!logFile || logError) return;
      try { appendFileSync(logFile, data); }
      catch (error) { logError = Error('Phase log write failed: ' + error.message); }
    };
    const capture = data => { out += data; persistLog(data); };
    let timedOut = false, finished = false, terminating = false, timer;
    const finish = (code, signal = null, error = null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (error) out += `\n${error.message}`;
      if (profile && code === 0 && !out.split(/\r?\n/).includes(profile.marker)) {
        error = Error('Missing required tier completion marker'); out += `\n${error.message}`;
      }
      persistLog(`\nEND ${new Date().toISOString()} code=${code} signal=${signal} timedOut=${timedOut}\n`);
      if (logError) { error = logError; out += `\n${error.message}`; }
      res({ file, status: classifySmokeResult({ code, signal, out, timedOut, error }),
        required, secs: Math.round((Date.now() - started) / 1000), out });
    };
    let p;
    try {
      p = spawnProcess(process.execPath, [profile?.file || file], { cwd: WEB, detached: process.platform !== 'win32',
        env: { ...env, ...profile?.env, ...(required ? { PROXION_SMOKE_REQUIRED: '1' } : {}) } });
    } catch (error) { finish(null, null, error); return; }
    p.stdout?.on('data', capture);
    p.stderr?.on('data', capture);
    p.on('error', (error) => finish(null, null, error));
    p.on('close', (code, signal) => { if (!terminating) finish(code, signal); });
    timer = setTimeout(async () => {
      timedOut = true; terminating = true;
      out += `\n(timed out after ${budget / 1000}s)`;
      try { await terminate(p); }
      catch (error) { out += `\n(process cleanup failed: ${error.message})`; }
      finish(null);
    }, budget);
  });
}

export async function runGroups(wanted, { run = runSmoke, write = (s) => process.stdout.write(s),
  required = process.env.PROXION_SMOKE_REQUIRED === '1' } = {}) {
  const results = [];
  for (const group of wanted) {
    for (const file of GROUPS[group]) {
      write(`${group.padEnd(14)} ${file.padEnd(28)} `);
      const mustRun = required || group === 'pod-required' || group === 'pod-acp' || group === 'pod-session' || group.startsWith('native-');
      const r = { ...await run(file, { required: mustRun,
        ...(group === 'pod-acp' ? { env: { ...process.env, PROXION_CSS_ACP: '1' } } : {}) }), required: mustRun };
      results.push(r);
      const label = r.status === 'passed' ? 'pass' : (r.status === 'skipped' ? 'SKIP' : 'FAIL');
      write(`${label}${r.required && r.status === 'skipped' ? ' (required)' : ''}  ${r.secs}s\n`);
      if (r.status !== 'passed') write(r.out.split('\n').map((l) => '    | ' + l).join('\n') + '\n');
    }
  }
  const passed = results.filter((r) => r.status === 'passed').length;
  const skipped = results.filter((r) => r.status === 'skipped').length;
  const failures = results.filter((r) => r.status === 'failed' || (r.required && r.status === 'skipped'));
  write(`\n${passed} passed, ${skipped} skipped, ${results.length - passed - skipped} failed.\n`);
  if (failures.length) write('Failed or required checks skipped: ' + failures.map((r) => r.file).join(', ') + '\n');
  return { results, exitCode: failures.length ? 1 : 0 };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = (await runGroups(selectGroups(process.argv.slice(2)))).exitCode; }
  catch (error) { console.error(error.message); process.exitCode = 2; }
}

// Account-scoped device linking. Certificates never leave the primary until
// the user approves the safety code for the requesting device.
import { t } from './i18n.js';
import { issueDeviceCert, verifyDeviceCert } from './device-cert.js';
import { appStorage } from './sealed-local.js';
import { closeDialog } from './focus-trap.js';

export function createPairing({ getSocket, getClientDid, getIdentityPrivKey, getPqSigner = null, getGatewayUrl,
    showToast, refreshDevices, getScope = () => '' }) {
    const state = { active: null };
    let serial = 0, reloadTimer = null;
    const starts = new Map();
    const $ = id => document.getElementById(id);
    const text = (id, value) => { const el = $(id); if (el) el.textContent = value; };
    const display = (id, value) => { const el = $(id); if (el) el.style.display = value; };
    const fail = () => showToast(t('common.updateFailed'), 'error');
    function context(asNew, code = null) {
        return { asNew, code, deviceDid: null, socket: getSocket(), actor: getClientDid(),
            scope: getScope(), requestId: `pair-${Date.now()}-${++serial}`, phase: 'starting', busy: false };
    }
    function current(ctx) {
        return !!ctx && state.active === ctx && ctx.scope === getScope()
            && ctx.actor === getClientDid() && ctx.socket === getSocket();
    }
    function matches(ev, ctx, asNew) {
        return current(ctx) && !!ctx.asNew === asNew && (!ev.pairing_code || ev.pairing_code === ctx.code);
    }
    function send(ctx, cmd, fields = {}) {
        try {
            if (ctx?.socket?.readyState === WebSocket.OPEN)
                return ctx.socket.send(JSON.stringify({ cmd, ...fields })) !== false;
        } catch { /* leave the flow retryable */ }
        return false;
    }
    function closeAll() {
        clearTimeout(reloadTimer); reloadTimer = null;
        closeDialog($('device-link-modal')); closeDialog($('pair-device-modal'));
        display('device-link-approve-row', 'none');
        text('device-link-code', ''); text('device-link-status', ''); text('device-link-safety', '');
        text('pair-device-status', ''); text('pair-device-safety', '');
        const qr = $('device-link-qr'); if (qr) qr.innerHTML = '';
        const input = $('pair-code-input'); if (input) input.value = '';
        state.active = null;
    }
    function deny() {
        const ctx = state.active;
        if (ctx?.code && ctx.phase !== 'complete') send(ctx, 'pair_cancel', { pairing_code: ctx.code });
        closeAll();
    }
    function startLinking() {
        if (state.active) deny();
        const ctx = context(false); state.active = ctx; starts.set(ctx.requestId, ctx);
        if (!send(ctx, 'pair_start', { request_id: ctx.requestId })) {
            starts.delete(ctx.requestId); closeAll(); showToast(t('pairing.notConnected'), 'error'); return false;
        }
        display('device-link-modal', 'flex'); display('device-link-approve-row', 'none');
        text('device-link-status', t('pairing.generating')); text('device-link-code', '');
        const qr = $('device-link-qr'); if (qr) qr.innerHTML = '';
        return true;
    }
    function onStarted(ev) {
        // Legacy gateways answer in request order; updated ones echo request_id.
        const ctx = ev.request_id ? starts.get(ev.request_id) : starts.values().next().value;
        if (!ctx) return;
        starts.delete(ctx.requestId);
        if (typeof ev.pairing_code !== 'string' || !ev.pairing_code) return;
        if (!current(ctx)) { send(ctx, 'pair_cancel', { pairing_code: ev.pairing_code }); return; }
        ctx.code = ev.pairing_code; ctx.phase = 'waiting';
        const qr = $('device-link-qr');
        if (qr && typeof QRCode !== 'undefined') {
            qr.innerHTML = '';
            try { new QRCode(qr, { text: JSON.stringify({v:1,gw:getGatewayUrl()||'',code:ctx.code}),
                width:200,height:200,colorDark:'#0f172a',colorLight:'#ffffff',correctLevel:QRCode.CorrectLevel.M }); } catch { /* code entry still works */ }
        }
        text('device-link-code', ctx.code);
        text('device-link-status', t('pairing.scanCode'));
    }
    async function safetyCode(did) {
        const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(did || ''));
        const hex = [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2,'0')).join('');
        return String(parseInt(hex.slice(0,8),16)%100000000).padStart(8,'0');
    }
    async function onRequest(ev) {
        const ctx = state.active;
        if (!matches(ev,ctx,false) || !ctx.code || typeof ev.device_did !== 'string') return;
        if (ctx.phase === 'approving' || (ctx.deviceDid === ev.device_did && (ctx.busy || ctx.safetyReady))) return;
        if (ctx.deviceDid && ctx.deviceDid !== ev.device_did) { deny(); fail(); return; }
        ctx.deviceDid = ev.device_did; ctx.safetyReady = false;
        const device = ctx.deviceDid;
        text('device-link-status',t('pairing.confirmCode'));
        text('device-link-safety',''); display('device-link-approve-row','none');
        try {
            const code = await safetyCode(device);
            if (!current(ctx) || ctx.deviceDid !== device) return;
            text('device-link-safety',code); ctx.safetyReady = true;
            display('device-link-approve-row','flex');
        } catch { if (current(ctx)) fail(); }
    }
    async function approve() {
        const ctx = state.active, priv = getIdentityPrivKey();
        if (!current(ctx) || ctx.asNew || !ctx.deviceDid || !ctx.safetyReady || !priv || ctx.busy) return false;
        const device = ctx.deviceDid, code = ctx.code;
        const valid = () => current(ctx) && ctx.deviceDid === device && ctx.code === code;
        ctx.busy = true;
        try {
            const pq = typeof getPqSigner === 'function' ? getPqSigner() : null;
            const cert = await issueDeviceCert(priv, ctx.actor, device, pq?.pub && pq?.sign ? { pqPub: pq.pub, pqSign: pq.sign } : {});
            if (!valid()) return false;
            if (!send(ctx,'pair_approve',{pairing_code:code,delegation_cert:cert,request_id:ctx.requestId})) { fail(); return false; }
            ctx.phase = 'approving'; text('device-link-status',t('pairing.approving')); display('device-link-approve-row','none');
            return true;
        } catch { if (valid()) showToast(t('pairing.certSignFailed'),'error'); return false; }
        finally { if (valid() && ctx.phase !== 'approving') ctx.busy = false; }
    }
    function beginAsNewDevice(code) {
        if (state.active) deny();
        if (typeof code !== 'string' || !code.trim()) { showToast(t('pairing.enterCode'),'error'); return false; }
        const ctx = context(true,code.trim()); state.active = ctx;
        if (!ctx.actor || !send(ctx,'pair_submit',{pairing_code:ctx.code,device_did:ctx.actor,request_id:ctx.requestId})) {
            closeAll(); showToast(t('pairing.notConnectedYet'),'error'); return false;
        }
        text('pair-device-status',t('pairing.contacting'));
        return true;
    }
    async function onSubmitted(ev) {
        const ctx = state.active;
        if (!matches(ev,ctx,true) || ctx.busy || ctx.phase === 'complete') return;
        ctx.phase = 'submitted'; text('pair-device-status',t('pairing.awaitingApproval'));
        text('pair-device-safety','');
        try { const code = await safetyCode(ctx.actor); if (current(ctx) && ctx.phase === 'submitted') text('pair-device-safety',code); }
        catch { if (current(ctx)) fail(); }
    }
    async function onApproved(ev) {
        const ctx = state.active;
        if (!matches(ev,ctx,true) || ctx.busy || ctx.phase === 'complete') return;
        ctx.busy = true;
        try {
            const account = await verifyDeviceCert(ev.delegation_cert,{expectedDeviceDid:ctx.actor,expectedAccountDid:ev.account_did});
            if (!current(ctx)) return;
            if (!account) { fail(); return; }
            const cert = JSON.stringify(ev.delegation_cert);
            await appStorage.setItemDurable('proxion_delegation_cert',cert);
            if (appStorage.getItem('proxion_delegation_cert') !== cert) throw Error('certificate_not_persisted');
            if (!current(ctx)) return;
            try { appStorage.setItem('proxion_wizard_done','1'); } catch { /* cert remains durable */ }
            display('onboarding-modal','none'); text('pair-device-status',t('pairing.reloading')); text('pair-device-safety','');
            ctx.phase = 'complete'; showToast(t('pairing.thisDeviceLinked'),'success');
            reloadTimer = setTimeout(() => { reloadTimer = null; if (current(ctx) && ctx.phase === 'complete') location.reload(); },1200);
        } catch { if (current(ctx)) fail(); }
        finally { if (current(ctx)) ctx.busy = false; }
    }
    function handleEvent(ev) {
        const ctx = state.active;
        switch (ev.type) {
            case 'pairing_started': onStarted(ev); return true;
            case 'pairing_request': return onRequest(ev);
            case 'pairing_submitted': return onSubmitted(ev);
            case 'pairing_approved': return onApproved(ev);
            case 'pairing_approve_ack':
                if (matches(ev,ctx,false) && ctx.phase === 'approving') { showToast(t('pairing.deviceLinked'),'success'); closeAll(); refreshDevices?.(); }
                return true;
            case 'pairing_invalid':
            case 'pairing_cancelled':
                if (!current(ctx) || ctx.phase === 'complete' || (ev.pairing_code && ev.pairing_code !== ctx.code)) return true;
                if (ev.request_id && ev.request_id !== ctx.requestId) return true;
                if (ev.reason === 'device_revoked') text('pair-device-status',t('pairing.deviceRevoked'));
                else if (ev.type === 'pairing_invalid') fail();
                closeAll(); return true;
            case 'error':
                if (!ev.cmd?.startsWith('pair_')) return false;
                if (current(ctx) && ctx.phase === 'complete') return true;
                if (current(ctx) && (!ev.request_id || ev.request_id === ctx.requestId)) { starts.delete(ctx.requestId); fail(); deny(); }
                return true;
            default: return false;
        }
    }
    return { startLinking,approve,deny,beginAsNewDevice,handleEvent,closeAll,_safetyCode:safetyCode,state };
}

// Outgoing admission and protocol support are distinct during a rollout pause.
export const BROWSER_DM_FILE_POLICY_VERSION = 1;
export function browserDmFileBuildMode(setting) {
    if (setting === undefined || setting === '1') return 'direct';
    if (setting === '0') return 'paused';
    throw Error('PROXION_DIRECT_FILES must be unset, 1 (direct), or 0 (pause new outgoing offers)');
}
export function parseBrowserDmFileMode(markers, legacyFixture = false) {
    if (Array.isArray(markers) && markers.length === 1) {
        if (markers[0] === '1') return 'direct';
        if (markers[0] === '0') return 'paused';
    }
    return Array.isArray(markers) && markers.length === 0 && legacyFixture === true ? 'legacy' : 'paused';
}
export function browserDmFileMode(doc) {
    const values = name => [...doc.querySelectorAll('meta[name="' + name + '"]')].map(node => node.getAttribute('content'));
    const fixture = values('proxion-legacy-dm-media-fixture');
    return parseBrowserDmFileMode(values('proxion-direct-files'), fixture.length === 1 && fixture[0] === '1');
}
export function browserRoomFileBuildMode(setting) {
    if (setting === undefined) return 'legacy';
    if (setting === '1') return 'direct';
    if (setting === '0') return 'paused';
    throw Error('PROXION_ROOM_DIRECT_FILES must be unset (legacy), 1 (direct), or 0 (pause new outgoing room offers)');
}
export function parseBrowserRoomFileMode(markers) {
    if (!Array.isArray(markers)) return 'paused';
    if (markers.length === 0) return 'legacy';
    if (markers.length === 1) {
        if (markers[0] === '1') return 'direct';
        if (markers[0] === '0') return 'paused';
    }
    return 'paused';
}
export function browserRoomFileMode(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return 'paused';
    const values = [...doc.querySelectorAll('meta[name="proxion-room-direct-files"]')].map(node => node.getAttribute('content'));
    return parseBrowserRoomFileMode(values);
}

// acl.js — access-control discovery + model detection (R100 A2).
//
// Proxion historically derived the ACL URL by appending ".acl" to a resource
// (works on CSS/NSS by convention, but the Solid Protocol says to discover it
// from the `Link: rel="acl"` header, never by string manipulation). It also only
// speaks Web Access Control (WAC); Inrupt ESS uses Access Control Policy (ACP).
// This module provides the pure discovery/detection helpers so pod.js can find
// the right access-control resource and pick the right authoring format.
//
// Pure functions only (no network); the network wrapper lives in pod.js so this
// stays trivially unit-testable.

// ACP resources advertise their Access Control Resource with this link relation;
// WAC advertises the ACL with rel="acl". Some ACP servers reuse rel="acl" to
// point at the ACR, so callers should treat the URL and the model separately.
export const ACP_ACCESS_CONTROL_REL = 'http://www.w3.org/ns/solid/acp#accessControl';

/**
 * Parse an HTTP `Link` header into `{ uri, rel }` entries (one per rel token,
 * since a link may carry a space-separated rel list). Relative URIs are returned
 * verbatim; resolve them against the resource with `resolveAgainst`.
 */
export function parseLinkHeader(value) {
    const out = [];
    if (!value || typeof value !== 'string') return out;
    const linkRe = /<([^>]*)>\s*((?:;[^,<]*)*)/g;
    let m;
    while ((m = linkRe.exec(value)) !== null) {
        const uri = m[1];
        const params = m[2] || '';
        const rels = [];
        const relRe = /rel\s*=\s*(?:"([^"]*)"|([^;,\s]+))/g;
        let rm;
        while ((rm = relRe.exec(params)) !== null) {
            const raw = (rm[1] || rm[2] || '').trim();
            raw.split(/\s+/).forEach((r) => { if (r) rels.push(r); });
        }
        if (rels.length === 0) out.push({ uri, rel: '' });
        else rels.forEach((rel) => out.push({ uri, rel }));
    }
    return out;
}

/** Resolve a (possibly relative) Link URI against the resource it came from. */
export function resolveAgainst(uri, baseUrl) {
    try { return new URL(uri, baseUrl).href; } catch (_) { return uri; }
}

/**
 * The access-control resource URL advertised for `resourceUrl`, resolved to an
 * absolute URL, or null if the header advertises none. Prefers the ACP
 * accessControl link, then rel="acl".
 */
export function accessControlUrl(linkHeader, resourceUrl) {
    const links = parseLinkHeader(linkHeader);
    const acp = links.find((l) => l.rel === ACP_ACCESS_CONTROL_REL);
    if (acp) return resolveAgainst(acp.uri, resourceUrl);
    const acl = links.find((l) => l.rel === 'acl');
    if (acl) return resolveAgainst(acl.uri, resourceUrl);
    return null;
}

/**
 * Which access-control model the server uses for a resource, from its Link header
 * (and the discovered ACR URL): 'acp' if it advertises the ACP accessControl
 * relation OR the access-control resource is a `.acr` (how CSS-ACP exposes it, via
 * rel="acl"); else 'wac' if it advertises rel="acl"; else null (caller falls back
 * to the .acl convention + WAC). Verified against a live CSS-ACP server: it
 * advertises `<...foo.acr>; rel="acl"`, so the rel alone cannot distinguish ACP
 * from WAC and the `.acr` suffix is the reliable signal.
 */
export function detectAclModel(linkHeader, acrUrl) {
    const links = parseLinkHeader(linkHeader);
    if (links.some((l) => l.rel === ACP_ACCESS_CONTROL_REL)) return 'acp';
    if (acrUrl && /\.acr(?:$|[?#])/.test(acrUrl)) return 'acp';
    if (links.some((l) => l.rel === 'acl')) return 'wac';
    return null;
}

// Only web IDs (absolute http(s) IRIs) may be named as agents in an ACR.
function _isWebId(w) {
    return typeof w === 'string' && /^https?:\/\/\S+$/.test(w) && !/[\s<>"]/.test(w);
}

const ACP_MODES = ['acl:Read', 'acl:Write', 'acl:Append', 'acl:Control'];

// Split a Turtle mode list ('acl:Read, acl:Append') into known ACP modes.
function _modes(list) {
    const modes = String(list || '').split(',').map((m) => m.trim()).filter(Boolean);
    if (!modes.every((m) => ACP_MODES.includes(m))) throw new Error('Unsupported access mode');
    return modes;
}

/**
 * Build an ACP Access Control Resource (turtle) granting the owner full control
 * and each member the modes in `memberModes` (default acl:Read), over the
 * resource and its members (the ACP analogue of WAC acl:default). Access Control
 * Policy v0.9.0. For a shared chat container, pass `acl:Read, acl:Write,
 * acl:Append` so participants can POST (the ACP analogue of buildChatAcl).
 *
 * ACP grants add up down the tree: an ancestor's acp:memberAccessControl still
 * applies here, unlike WAC where the nearest ACL replaces inherited ones. So the
 * ACR also denies, to every agent that is neither the owner nor a member, each
 * mode this audience does not grant them; in ACP a deny overrides any allow,
 * inherited ones included. On the resource itself that is every mode except
 * `publicModes`; on its members it is every mode. The deny never matches the
 * owner or a member (acp:noneOf), so ancestors cannot widen or narrow them here.
 * Verified against CSS with public and authenticated member grants on an ancestor.
 *
 * A deny also overrides allows written further down: a descendant's own ACR cannot
 * grant past its ancestor's member deny. So a container whose descendants get a
 * wider audience of their own (rooms/<id>/ and its voice.json roster, the friends
 * containers and each peer's file) passes `{ denyBelow: false }`: the deny then
 * covers the container itself only, and its children inherit only the allows.
 */
export function buildAcpAcr(ownerWebId, memberWebIds, resourceUrl, memberModes = 'acl:Read', publicModes = null,
    { denyBelow = true } = {}) {
    if (!_isWebId(ownerWebId)) throw new Error('Invalid owner WebID');
    if (!_isWebId(resourceUrl)) throw new Error('Invalid resource URL');
    const members = [...new Set((memberWebIds || []).filter(_isWebId))].filter((w) => w !== ownerWebId);
    const granted = _modes(memberModes);
    const open = publicModes ? _modes(publicModes) : [];
    const hasMembers = members.length > 0 && granted.length > 0;
    const membersBlock = hasMembers
        ? `<#members-ac> a acp:AccessControl; acp:apply <#members-policy>.\n` +
          `<#members-policy> a acp:Policy; acp:allow ${granted.join(', ')}; acp:anyOf <#members-matcher>.\n` +
          `<#members-matcher> a acp:Matcher; acp:agent ${members.map((w) => `<${w}>`).join(', ')}.\n`
        : '';
    // Optional public grant (the ACP analogue of WAC's foaf:Agent authorization):
    // a matcher on acp:PublicAgent. Used for the public-Append drop-box inboxes.
    // It stays on the resource only: propagating public acl:Append to children
    // would let a third party tamper another sender's dropped envelope in a
    // drop-box inbox. The WAC equivalent withholds it too.
    const publicBlock = open.length
        ? `<#public-ac> a acp:AccessControl; acp:apply <#public-policy>.\n` +
          `<#public-policy> a acp:Policy; acp:allow ${open.join(', ')}; acp:anyOf <#public-matcher>.\n` +
          `<#public-matcher> a acp:Matcher; acp:agent acp:PublicAgent.\n`
        : '';
    const allowed = ['<#owner-matcher>', ...(hasMembers ? ['<#members-matcher>'] : [])].join(', ');
    const deny = (name, modes) => `<#${name}> a acp:AccessControl; acp:apply <#${name.replace(/-ac$/, '-policy')}>.\n`
        + `<#${name.replace(/-ac$/, '-policy')}> a acp:Policy; acp:deny ${modes.join(', ')};\n`
        + `   acp:allOf <#anyone>; acp:noneOf ${allowed}.\n`;
    const closedHere = ACP_MODES.filter((m) => !open.includes(m));
    // Without a public grant one deny covers both levels.
    const shared = !open.length && denyBelow;
    const hereDeny = shared ? 'others-ac' : (closedHere.length ? 'others-here-ac' : null);
    const childDeny = denyBelow ? (shared ? 'others-ac' : 'others-children-ac') : null;
    const accessControls = ['<#owner-ac>', ...(hasMembers ? ['<#members-ac>'] : []),
        ...(open.length ? ['<#public-ac>'] : []), ...(hereDeny ? [`<#${hereDeny}>`] : [])].join(', ');
    const memberControls = ['<#owner-ac>', ...(hasMembers ? ['<#members-ac>'] : []),
        ...(childDeny ? [`<#${childDeny}>`] : [])].join(', ');
    return '@prefix acp: <http://www.w3.org/ns/solid/acp#>.\n@prefix acl: <http://www.w3.org/ns/auth/acl#>.\n\n'
        + `<> a acp:AccessControlResource; acp:resource <${resourceUrl}>;\n`
        + `   acp:accessControl ${accessControls};\n`
        + `   acp:memberAccessControl ${memberControls}.\n\n`
        + '<#owner-ac> a acp:AccessControl; acp:apply <#owner-policy>.\n'
        + '<#owner-policy> a acp:Policy; acp:allow acl:Read, acl:Write, acl:Control; acp:anyOf <#owner-matcher>.\n'
        + `<#owner-matcher> a acp:Matcher; acp:agent <${ownerWebId}>.\n`
        + membersBlock
        + publicBlock
        + (hereDeny && hereDeny !== childDeny ? deny(hereDeny, closedHere) : '')
        + (childDeny ? deny(childDeny, ACP_MODES) : '')
        + (hereDeny || childDeny ? '<#anyone> a acp:Matcher; acp:agent acp:PublicAgent.\n' : '');
}

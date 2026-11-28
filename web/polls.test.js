// polls.js — R59F: format/parse round-trip and malformed-input handling.
import { describe, it, expect, vi } from 'vitest';
import { formatPoll, parsePoll, pollVoteChange, POLL_EMOJI, MAX_POLL_OPTIONS, createPolls } from './polls.js';

describe('formatPoll', () => {
    it('formats question + options with keycap prefixes', () => {
        const s = formatPoll('Pizza night?', ['Friday', 'Saturday']);
        expect(s).toBe('📊 Pizza night?\n1️⃣ Friday\n2️⃣ Saturday');
    });
    it('trims, drops empties, caps at 5', () => {
        const s = formatPoll(' Q ', ['a', '', ' b ', 'c', 'd', 'e', 'f']);
        const lines = s.split('\n');
        expect(lines[0]).toBe('📊 Q');
        expect(lines.length).toBe(1 + MAX_POLL_OPTIONS);
    });
    it('rejects missing question or <2 options', () => {
        expect(formatPoll('', ['a', 'b'])).toBeNull();
        expect(formatPoll('Q', ['only'])).toBeNull();
        expect(formatPoll('Q', [])).toBeNull();
    });
});

describe('parsePoll', () => {
    it('round-trips formatPoll output', () => {
        const s = formatPoll('Best option?', ['one', 'two', 'three']);
        const p = parsePoll(s);
        expect(p.question).toBe('Best option?');
        expect(p.options.map(o => o.text)).toEqual(['one', 'two', 'three']);
        expect(p.options.map(o => o.emoji)).toEqual(POLL_EMOJI.slice(0, 3));
    });
    it('rejects non-polls and malformed polls', () => {
        expect(parsePoll('hello world')).toBeNull();
        expect(parsePoll('📊 question only')).toBeNull();          // no options
        expect(parsePoll('📊 q\n1️⃣ a')).toBeNull();               // one option
        expect(parsePoll('📊 q\n2️⃣ a\n1️⃣ b')).toBeNull();        // wrong order
        expect(parsePoll('📊 q\n1️⃣ a\n3️⃣ b')).toBeNull();        // gap
        expect(parsePoll('📊 q\n1️⃣\n2️⃣ b')).toBeNull();          // empty option
        expect(parsePoll('')).toBeNull();
        expect(parsePoll(null)).toBeNull();
    });
    it('a message merely mentioning 📊 mid-text is not a poll', () => {
        expect(parsePoll('check the 📊 chart')).toBeNull();
    });
});

describe('pollVoteChange', () => {
    const [A, B] = POLL_EMOJI;
    it('casts a first vote', () => {
        expect(pollVoteChange({}, A, 'me')).toEqual({ add: A, remove: [] });
    });
    it('moves an existing vote to the new option', () => {
        expect(pollVoteChange({ [A]: ['me', 'x'] }, B, 'me')).toEqual({ add: B, remove: [A] });
    });
    it('clears the vote when the same option is picked again', () => {
        expect(pollVoteChange({ [A]: ['me'] }, A, 'me')).toEqual({ add: null, remove: [A] });
    });
    it("ignores other people's votes and non-poll reactions", () => {
        expect(pollVoteChange({ [A]: ['x'], '👍': ['me'] }, B, 'me')).toEqual({ add: B, remove: [] });
    });
});


describe('poll creation capability', () => {
    it('preserves the draft and modal inputs when the current conversation cannot accept votes', () => {
        const input = { value: 'Keep this draft', dispatchEvent: vi.fn() };
        const modal = { style: { display: 'none' } };
        const question = { value: 'Keep this question' };
        global.document = { getElementById: (id) => ({ 'message-input': input, 'poll-modal': modal, 'poll-question': question }[id]) };
        const onUnavailable = vi.fn();
        const p = createPolls({ showToast: vi.fn(), canCreatePoll: () => false, onUnavailable });
        p.openPollModal();
        p.submitPoll();
        expect(input.value).toBe('Keep this draft');
        expect(question.value).toBe('Keep this question');
        expect(modal.style.display).toBe('none');
        expect(input.dispatchEvent).not.toHaveBeenCalled();
        expect(onUnavailable).toHaveBeenCalledTimes(2);
        delete global.document;
    });
});


describe('poll creation context', () => {
    function setup() {
        const elements = Object.fromEntries(['poll-modal', 'poll-question', 'message-input', 'message-form', 'compose-more-toggle', ...Array.from({length:5}, (_, i) => 'poll-opt-' + (i+1))]
            .map(id => [id, { value: '', style: { display: 'none' }, checked: true, focus: vi.fn(), dispatchEvent: vi.fn() }]));
        global.document = { getElementById: id => elements[id] || null };
        return elements;
    }
    it('preserves an existing composer draft instead of replacing it with a poll', () => {
        const els = setup(), showToast = vi.fn(); els['message-input'].value = 'Keep this message';
        const p = createPolls({ showToast });
        p.openPollModal(); p.submitPoll();
        expect(els['message-input'].value).toBe('Keep this message');
        expect(els['poll-modal'].style.display).toBe('none');
        expect(showToast).toHaveBeenCalledWith('poll.draftPending');
        expect(els['message-form'].dispatchEvent).not.toHaveBeenCalled();
    });
    it('refuses submission after switching conversation or account, keeping poll fields intact', () => {
        const els = setup(), onUnavailable = vi.fn();
        let view = { id: 'room-1', type: 'local_room' }, session = 1;
        const p = createPolls({ showToast: vi.fn(), onUnavailable, getActiveView: () => view, getSessionId: () => session });
        p.openPollModal(); expect(els['compose-more-toggle'].checked).toBe(false);
        expect(els['poll-question'].focus).toHaveBeenCalledOnce();
        els['poll-question'].value = 'Keep this question'; els['poll-opt-1'].value = 'A'; els['poll-opt-2'].value = 'B';
        view = { ...view, id: 'room-2' }; p.submitPoll();
        expect(els['poll-question'].value).toBe('Keep this question');
        view = { ...view, id: 'room-1' }; session++; p.submitPoll();
        expect(onUnavailable).toHaveBeenCalledTimes(2);
        expect(els['message-form'].dispatchEvent).not.toHaveBeenCalled();
    });
});

describe('poll modal completion', () => {
    function fixture() {
        const els = Object.fromEntries(['poll-modal', 'poll-question', 'message-input', 'message-form', ...Array.from({length: 5}, (_,i) => `poll-opt-${i+1}`)]
            .map(id => [id, {value:'', style:{display:'none'}, focus:vi.fn(), dispatchEvent:vi.fn()}]));
        global.document = {getElementById:id => els[id] || null};
        const polls = createPolls({showToast:vi.fn()});
        polls.openPollModal(); els['poll-question'].value='Dinner?'; els['poll-opt-1'].value='Pizza'; els['poll-opt-2'].value='Soup';
        return {els,polls};
    }
    it('does not submit cancelled poll fields', () => {
        const {els,polls}=fixture(); polls.closePollModal(); polls.submitPoll();
        expect(els['message-form'].dispatchEvent).not.toHaveBeenCalled();
        expect(els['message-input'].value).toBe('');
    });
    it('consumes the modal context before a synchronous composer clears the draft', () => {
        const {els,polls}=fixture();
        els['message-form'].dispatchEvent.mockImplementation(() => {els['message-input'].value='';});
        polls.submitPoll(); polls.submitPoll();
        expect(els['message-form'].dispatchEvent).toHaveBeenCalledTimes(1);
    });
});

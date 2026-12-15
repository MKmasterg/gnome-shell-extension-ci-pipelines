/* GNOME Shell panel and popup for the selected CI profile. */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import * as C from './lib/common.js';
import {getActiveProfile, getProfiles} from './lib/profiles.js';
import {Watcher} from './lib/watcher.js';

const VERTICAL = Clutter.Orientation.VERTICAL;
const CENTER = Clutter.ActorAlign.CENTER;

// icon: null means the bundled merge-request glyph
const PANEL_STATE_META = {
    error: {icon: 'network-error-symbolic', color: 'failed'},
    failed: {icon: 'window-close-symbolic', color: 'failed'},
    running: {icon: 'media-playback-start-symbolic', color: 'running'},
    pending: {icon: 'content-loading-symbolic', color: 'pending'},
    success: {icon: 'object-select-symbolic', color: 'success'},
    idle: {icon: null, color: null},
};

// Secondary text is dimmed with opacity, not a fixed grey, so it keeps its
// contrast on both the light and the dark shell theme.
const DIM = 150;
const MAX_STAGE_GLYPHS = 8;
const SUBTITLE_TICK_S = 5;

function openUrl(url) {
    try {
        Gio.AppInfo.launch_default_for_uri(url, null);
    } catch (err) {
        console.error(`[gitlab-mr-pipelines] cannot open ${url}: ${err.message}`);
    }
}

function makeLabel(text, {cls = '', dim = false, expand = false, wrap = false} = {}) {
    const l = new St.Label({text, style_class: cls, x_expand: expand, y_align: CENTER});
    if (wrap) {
        l.clutter_text.line_wrap = true;
        l.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        l.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    } else {
        l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    }
    if (dim)
        l.opacity = DIM;
    return l;
}

function makeStatusIcon(status, cls) {
    const meta = C.statusMeta(status);
    return new St.Icon({
        icon_name: meta.icon,
        style_class: `${cls} glp-c-${meta.color}`,
        y_align: CENTER,
    });
}

const PipelineIndicator = GObject.registerClass(
class PipelineIndicator extends PanelMenu.Button {
    _init(extension, settings, mrGicon) {
        super._init(0.5, 'CI Pipelines');

        this._extension = extension;
        this._profile = null;
        this._tabs = new Map();
        this._settings = settings;
        this._mrGicon = mrGicon;
        this._data = null;
        this._refreshing = false;
        this._expanded = new Set();        // entry keys with details shown
        this._expandedStages = new Set();  // "<key>\n<stage>" for opened green stages
        this._openFolds = new Set();       // fold-row ids the user expanded
        this._panelColorCls = null;
        this._tickId = 0;

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        this._panelIcon = new St.Icon({style_class: 'system-status-icon'});
        this._panelCount = new St.Label({
            style_class: 'glp-panel-count',
            y_align: CENTER,
            visible: false,
        });
        box.add_child(this._panelIcon);
        box.add_child(this._panelCount);
        this.add_child(box);

        this._buildSkeleton();
        this.menu.connect('open-state-changed', (_menu, open) => this._onOpenChanged(open));
        this.connect('destroy', () => this._stopTicker());

        this._renderPanel();
        this._renderBody();
    }

    setProfiles(profiles, activeId) {
        const tabLabels = profiles.map(({id, name, provider}) => [id, name, provider]);
        const signature = JSON.stringify(tabLabels);
        if (signature !== this._tabSignature) {
            this._tabSignature = signature;
            this._tabList.destroy_all_children();
            this._tabs.clear();
            for (const [id, name, provider] of tabLabels) {
                const providerName = provider === 'github' ? 'GitHub' : 'GitLab';
                const label = new St.Label({text: C.truncate(name, 24), y_align: CENTER});
                label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
                const button = new St.Button({
                    style_class: 'button glp-profile-tab',
                    child: label,
                    accessible_name: `${name}, ${providerName}`,
                    can_focus: true,
                });
                button.connect('clicked', () => this._extension.selectProfile(id));
                button.connect('key-focus-in', () => this._revealTab(button));
                this._tabList.add_child(button);
                this._tabs.set(id, button);
            }
        }

        for (const [id, button] of this._tabs)
            button.checked = id === activeId;
        this._tabScroll.visible = profiles.length > 0;
    }

    setProfile(profile, data) {
        this._profile = profile;
        this._expanded.clear();
        this._expandedStages.clear();
        this._openFolds.clear();
        this._scroll.vadjustment.value = 0;
        this._refreshButton.reactive = profile !== null;
        this._refreshButton.can_focus = profile !== null;
        this._title.text = profile === null ? 'CI Pipelines'
            : profile.provider === 'github' ? 'Pull requests' : 'Merge requests';
        this.update(data);
        const tab = this._tabs.get(profile?.id);
        if (tab && this.menu.isOpen)
            this._revealTab(tab);
    }

    _revealTab(button) {
        const adjustment = this._tabScroll.hadjustment;
        const {x1, x2} = button.get_allocation_box();
        if (x1 < adjustment.value)
            adjustment.value = x1;
        else if (x2 > adjustment.value + adjustment.page_size)
            adjustment.value = x2 - adjustment.page_size;
    }

    update(data) {
        this._data = data;
        this._refreshing = false;
        this._renderPanel();
        this._renderSubtitle();
        // the body can hold hundreds of actors; only build it when visible
        if (this.menu.isOpen)
            this._renderBody();
    }

    // entries that should drive the panel and the summary
    _live() {
        return (this._data?.entries ?? []).filter(e => !e.stale);
    }

    // ── panel ──────────────────────────────────────────────────────────

    _renderPanel() {
        const d = this._data;
        const state = d === null || !d.configured ? 'idle' : d.aggregate;
        const meta = PANEL_STATE_META[state] ?? PANEL_STATE_META.idle;

        if (meta.icon !== null)
            this._panelIcon.icon_name = meta.icon;
        else
            this._panelIcon.gicon = this._mrGicon;

        const cls = meta.color !== null ? `glp-c-${meta.color}` : null;
        if (cls !== this._panelColorCls) {
            for (const actor of [this._panelIcon, this._panelCount]) {
                if (this._panelColorCls !== null)
                    actor.remove_style_class_name(this._panelColorCls);
                if (cls !== null)
                    actor.add_style_class_name(cls);
            }
            this._panelColorCls = cls;
        }

        // the number answers "how many need me?" — only for states that do
        let count = 0;
        if (d !== null && ['failed', 'running', 'pending'].includes(state))
            count = C.countByState(this._live())[state];
        this._panelCount.text = String(count);
        this._panelCount.visible = count > 0 && this._settings.get_boolean('show-panel-count');
        this.accessible_name = `${this._profile?.name ?? 'CI Pipelines'}: ${state}${count > 0 ? `, ${count}` : ''}`;
    }

    // ── popup skeleton (built once) ────────────────────────────────────

    _buildSkeleton() {
        const section = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(section);

        const root = new St.BoxLayout({orientation: VERTICAL, style_class: 'glp-root'});
        section.actor.add_child(root);

        const header = new St.BoxLayout({style_class: 'glp-header'});
        const titles = new St.BoxLayout({orientation: VERTICAL, x_expand: true, y_align: CENTER});
        this._title = makeLabel('CI Pipelines', {cls: 'glp-title'});
        titles.add_child(this._title);
        this._subtitle = makeLabel('', {cls: 'glp-subtitle', dim: true});
        titles.add_child(this._subtitle);
        header.add_child(titles);
        this._refreshButton = this._iconButton('view-refresh-symbolic', 'Refresh now', () => {
            this._refreshing = true;
            this._renderSubtitle();
            this._extension.refreshProfile();
        });
        this._refreshButton.reactive = false;
        this._refreshButton.can_focus = false;
        header.add_child(this._refreshButton);
        header.add_child(this._iconButton('emblem-system-symbolic', 'Settings', () => {
            this.menu.close();
            this._extension.openPreferences();
        }));
        root.add_child(header);

        this._tabScroll = new St.ScrollView({
            style_class: 'glp-profile-scroll',
            hscrollbar_policy: St.PolicyType.AUTOMATIC,
            vscrollbar_policy: St.PolicyType.NEVER,
            overlay_scrollbars: false,
            visible: false,
        });
        this._tabList = new St.BoxLayout({style_class: 'glp-profile-tabs'});
        this._tabScroll.set_child(this._tabList);
        root.add_child(this._tabScroll);

        this._scroll = new St.ScrollView({
            style_class: 'glp-scroll vfade',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
        });
        this._body = new St.BoxLayout({orientation: VERTICAL, style_class: 'glp-body'});
        this._scroll.set_child(this._body);
        root.add_child(this._scroll);

        this._renderSubtitle();
    }

    _onOpenChanged(open) {
        this._stopTicker();
        if (!open)
            return;
        const selected = this._tabs.get(this._profile?.id);
        if (selected)
            this._revealTab(selected);
        // relative times and running durations go stale while closed
        this._renderSubtitle();
        this._renderBody();
        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, SUBTITLE_TICK_S, () => {
            this._renderSubtitle();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopTicker() {
        if (this._tickId !== 0) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
    }

    _renderSubtitle() {
        const d = this._data;
        let text;
        if (this._refreshing) {
            text = 'Refreshing…';
        } else if (this._profile === null) {
            text = 'Add a profile to get started';
        } else if (d === null) {
            text = 'Loading…';
        } else if (!d.configured) {
            text = 'Not connected';
        } else {
            const c = C.countByState(this._live());
            const parts = [];
            if (c.failed > 0)
                parts.push(`${c.failed} failing`);
            if (c.running > 0)
                parts.push(`${c.running} running`);
            if (c.pending > 0)
                parts.push(`${c.pending} pending`);
            if (c.success > 0)
                parts.push(`${c.success} passed`);
            if (d.refreshedAt > 0)
                parts.push(`updated ${C.relativeTime(d.refreshedAt)}`);
            text = parts.join('  ·  ');
        }
        this._subtitle.text = text;
    }

    // ── popup body (rebuilt on every update) ───────────────────────────

    _renderBody() {
        const scrollY = this._scroll.vadjustment.value;
        this._body.destroy_all_children();

        const d = this._data;
        if (this._profile === null || d?.configured === false) {
            const ph = this._placeholder('dialog-password-symbolic',
                this._profile === null ? 'No profiles' : 'Profile not connected',
                this._profile === null
                    ? 'Add a GitLab or GitHub profile in Settings.'
                    : 'Set up a token or a matching ~/.netrc entry in Settings.');
            const btn = this._pillButton('Open Settings', 'emblem-system-symbolic', () => {
                this.menu.close();
                this._extension.openPreferences();
            });
            btn.x_align = CENTER;
            ph.add_child(btn);
            this._body.add_child(ph);
            return;
        }

        if (d === null) {
            this._body.add_child(this._placeholder('content-loading-symbolic', 'Loading requests…'));
            return;
        }

        if (d.error !== null)
            this._body.add_child(this._errorBanner(d.error));

        const now = Date.now();
        const open = d.entries.filter(e => e.kind === 'open' && !e.stale);
        const stale = d.entries.filter(e => e.kind === 'open' && e.stale);
        const merged = d.entries.filter(e => e.kind === 'merged');
        // passed post-merge pipelines are history — fold them like stale MRs
        const mergedLive = merged.filter(e => C.entryStatus(e) !== 'success');
        const mergedDone = merged.filter(e => C.entryStatus(e) === 'success');

        if (open.length + stale.length > 0) {
            this._body.add_child(this._sectionHeader('Open', open.length));
            for (const e of open)
                this._body.add_child(this._mrBlock(e, now));
            if (stale.length > 0) {
                const days = this._settings.get_int('stale-after-days');
                this._body.add_child(this._fold('stale', `Idle for ${days}+ days`, stale, now));
            }
        }
        if (merged.length > 0) {
            this._body.add_child(this._sectionHeader('Merged · target branch', mergedLive.length));
            for (const e of mergedLive)
                this._body.add_child(this._mrBlock(e, now));
            if (mergedDone.length > 0)
                this._body.add_child(this._fold('merged-done', 'Passed on target branch', mergedDone, now));
        }
        if (open.length + stale.length + merged.length === 0 && d.error === null) {
            const requestType = this._profile.provider === 'github' ? 'pull' : 'merge';
            this._body.add_child(this._placeholder('object-select-symbolic', 'All quiet',
                `No open or recently merged ${requestType} requests.`));
        }

        // keep the reader's place across the periodic rebuild
        this._scroll.vadjustment.value = scrollY;
    }

    // One collapsible row standing in for a group of low-signal MRs.
    _fold(id, title, entries, now) {
        const expanded = this._openFolds.has(id);
        const block = new St.BoxLayout({orientation: VERTICAL});

        const head = new St.Button({
            style_class: 'popup-menu-item glp-fold',
            can_focus: true,
            x_expand: true,
            accessible_name: `${title}, ${entries.length} requests`,
        });
        const row = new St.BoxLayout({x_expand: true, style_class: 'glp-fold-row'});
        const chevron = new St.Icon({
            icon_name: expanded ? 'pan-down-symbolic' : 'pan-end-symbolic',
            style_class: 'glp-fold-chevron',
            y_align: CENTER,
        });
        row.add_child(chevron);
        row.add_child(makeLabel(title, {cls: 'glp-fold-title', expand: true}));
        // status mix at a glance, e.g. "✕ 5  ⚙ 2"
        const mix = new St.BoxLayout({style_class: 'glp-fold-mix', y_align: CENTER});
        const counts = new Map();
        for (const e of entries) {
            const st = C.entryStatus(e);
            counts.set(st, (counts.get(st) ?? 0) + 1);
        }
        for (const [st, n] of [...counts].sort((a, b) =>
            C.statusPriority(a[0]) - C.statusPriority(b[0]))) {
            mix.add_child(makeStatusIcon(st, 'glp-fold-glyph'));
            mix.add_child(makeLabel(String(n), {cls: 'glp-fold-count glp-num', dim: true}));
        }
        row.add_child(mix);
        row.opacity = 220;
        head.set_child(row);

        const list = new St.BoxLayout({orientation: VERTICAL, visible: expanded});
        const fill = at => {
            for (const e of entries)
                list.add_child(this._mrBlock(e, at));
        };
        if (expanded)
            fill(now);

        head.connect('clicked', () => {
            const show = !list.visible;
            if (show) {
                this._openFolds.add(id);
                if (list.get_n_children() === 0)
                    fill(Date.now());
            } else {
                this._openFolds.delete(id);
            }
            list.visible = show;
            chevron.icon_name = show ? 'pan-down-symbolic' : 'pan-end-symbolic';
        });

        block.add_child(head);
        block.add_child(list);
        return block;
    }

    _sectionHeader(title, count) {
        const box = new St.BoxLayout({style_class: 'glp-section'});
        box.add_child(makeLabel(title.toUpperCase(), {cls: 'glp-section-title', dim: true, expand: true}));
        box.add_child(makeLabel(String(count), {cls: 'glp-section-count glp-num', dim: true}));
        return box;
    }

    _mrBlock(entry, now) {
        const status = C.entryStatus(entry);
        const meta = C.statusMeta(status);
        const stages = C.groupStages(entry.jobs);
        const expanded = this._expanded.has(entry.key);

        const block = new St.BoxLayout({orientation: VERTICAL, style_class: 'glp-mr-block'});
        // a merged MR whose main pipeline passed is history, not a to-do
        if (entry.kind === 'merged' && status === 'success')
            block.opacity = 200;

        const card = new St.Button({
            style_class: 'popup-menu-item glp-card',
            can_focus: true,
            x_expand: true,
            accessible_name: `${entry.requestRef} ${entry.title}, ${meta.label}`,
        });
        const grid = new St.BoxLayout({orientation: VERTICAL, x_expand: true});

        const top = new St.BoxLayout({style_class: 'glp-card-row', x_expand: true});
        top.add_child(makeStatusIcon(status, 'glp-card-icon'));
        top.add_child(makeLabel(entry.title, {cls: 'glp-card-title', expand: true}));
        if (stages.length > 0)
            top.add_child(this._stageStrip(stages));
        const chevron = new St.Icon({
            icon_name: expanded ? 'pan-down-symbolic' : 'pan-end-symbolic',
            style_class: 'glp-chevron',
            y_align: CENTER,
        });
        chevron.opacity = DIM;
        top.add_child(chevron);
        grid.add_child(top);

        const bottom = new St.BoxLayout({style_class: 'glp-card-row glp-card-meta', x_expand: true});
        bottom.add_child(makeLabel(this._metaText(entry, status, stages, now),
            {cls: 'glp-meta', dim: true, expand: true}));
        const elapsed = C.formatDuration(C.pipelineElapsed(entry.jobs, now));
        if (elapsed !== '')
            bottom.add_child(makeLabel(elapsed, {cls: 'glp-meta glp-num', dim: true}));
        grid.add_child(bottom);
        card.set_child(grid);

        const details = new St.BoxLayout({
            orientation: VERTICAL,
            style_class: 'glp-details',
            visible: expanded,
        });
        if (expanded)
            this._fillDetails(details, entry, stages, now);

        card.connect('clicked', () => {
            const show = !details.visible;
            if (show) {
                this._expanded.add(entry.key);
                if (details.get_n_children() === 0)
                    this._fillDetails(details, entry, stages, Date.now());
            } else {
                this._expanded.delete(entry.key);
            }
            details.visible = show;
            chevron.icon_name = show ? 'pan-down-symbolic' : 'pan-end-symbolic';
        });

        block.add_child(card);
        block.add_child(details);
        return block;
    }

    // Second card line: where it lives + what it needs from you, in words
    // (the status colour is never the only signal).
    _metaText(entry, status, stages, now) {
        const parts = [`${C.shortProject(entry.project)} ${entry.requestRef}`];
        if (entry.kind === 'merged')
            parts[0] += ` → ${entry.targetBranch}`;

        const jobs = entry.jobs ?? [];
        if (entry.lookupError !== null && entry.pipeline === null) {
            parts.push('workflow lookup failed');
        } else if (status === 'failed') {
            const failed = jobs.filter(j => C.jobStatus(j) === 'failed');
            parts.push(failed.length > 0
                ? `failed: ${failed[0].name}${failed.length > 1 ? ` +${failed.length - 1}` : ''}`
                : 'failed');
        } else if (status === 'running' && jobs.length > 0) {
            const done = jobs.filter(j => C.TERMINAL_STATUSES.has(j.status)).length;
            parts.push(`running ${done}/${jobs.length}`);
        } else if (status === 'waiting-main') {
            parts.push(`waiting for ${entry.targetBranch} pipeline`);
        } else {
            parts.push(C.statusMeta(status).label);
        }

        if (entry.kind === 'open') {
            if (entry.mr.has_conflicts)
                parts.push('conflicts');
            else if (status === 'success' && entry.mr.detailed_merge_status === 'mergeable')
                parts.push('ready to merge');
            parts.push(C.relativeTime(entry.updatedAt, now));
        } else {
            parts.push(`merged ${C.relativeTime(Date.parse(entry.mr.merged_at), now)}`);
        }
        return parts.join(' · ');
    }

    // GitLab-style mini pipeline graph: one glyph per stage.
    _stageStrip(stages) {
        const box = new St.BoxLayout({style_class: 'glp-stage-strip', y_align: CENTER});
        const shown = stages.length > MAX_STAGE_GLYPHS
            ? stages.slice(0, MAX_STAGE_GLYPHS - 1)
            : stages;
        for (const s of shown)
            box.add_child(makeStatusIcon(s.status, 'glp-stage-glyph'));
        if (shown.length < stages.length)
            box.add_child(makeLabel(`+${stages.length - shown.length}`, {cls: 'glp-stage-more', dim: true}));
        return box;
    }

    _fillDetails(box, entry, stages, now) {
        const p = entry.pipeline;

        const branches = entry.kind === 'open'
            ? `${entry.sourceBranch} → ${entry.targetBranch}`
            : `${entry.targetBranch} pipeline for the merge commit`;
        const github = this._profile.provider === 'github';
        box.add_child(makeLabel(
            p !== null && !github ? `${branches} · pipeline #${p.id}` : branches,
            {cls: 'glp-detail-line', dim: true}));

        const actions = new St.BoxLayout({style_class: 'glp-actions'});
        actions.add_child(this._pillButton(github ? 'Pull request' : 'Merge request', 'send-to-symbolic',
            () => this._open(entry.webUrl)));
        if (p !== null) {
            actions.add_child(this._pillButton(github ? 'Actions' : 'Pipeline', 'send-to-symbolic',
                () => this._open(p.web_url)));
        }
        if (entry.kind === 'open') {
            const copy = this._pillButton('Copy branch', 'edit-copy-symbolic', () => {
                St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, entry.sourceBranch);
                copy._glpLabel.text = 'Copied';
            });
            actions.add_child(copy);
        }
        box.add_child(actions);
        if (entry.lookupError !== null) {
            box.add_child(makeLabel(entry.lookupError, {cls: 'glp-detail-note', dim: true, wrap: true}));
            if (p === null || stages.length === 0)
                return;
        }

        if (p === null) {
            const text = entry.kind === 'merged'
                ? (entry.mainState === 'waiting'
                    ? `Waiting for the ${entry.targetBranch} pipeline to start…`
                    : 'No pipeline found for the merge commit')
                : 'No pipeline for the latest commit';
            box.add_child(makeLabel(text, {cls: 'glp-detail-note', dim: true}));
            return;
        }
        if (stages.length === 0) {
            box.add_child(makeLabel(
                C.ACTIVE_STATUSES.has(p.status) ? 'Jobs starting…' : 'No jobs',
                {cls: 'glp-detail-note', dim: true}));
            return;
        }

        for (const stage of stages)
            box.add_child(this._stageBlock(entry, stage, now));
    }

    // Green stages collapse to one line; anything else lists its jobs.
    _stageBlock(entry, stage, now) {
        const key = `${entry.key}\n${stage.name}`;
        const settled = stage.status === 'success' || stage.status === 'skipped';
        const showJobs = !settled || this._expandedStages.has(key);

        const block = new St.BoxLayout({orientation: VERTICAL});
        const head = new St.Button({
            style_class: settled ? 'popup-menu-item glp-stage' : 'glp-stage',
            reactive: settled,
            can_focus: settled,
            x_expand: true,
            accessible_name: `Stage ${stage.name}, ${C.statusMeta(stage.status).label}`,
        });
        const row = new St.BoxLayout({x_expand: true});
        row.add_child(makeStatusIcon(stage.status, 'glp-stage-icon'));
        row.add_child(makeLabel(stage.name, {cls: 'glp-stage-name', expand: true}));
        const done = stage.jobs.filter(j => C.TERMINAL_STATUSES.has(j.status)).length;
        row.add_child(makeLabel(
            settled ? `${stage.jobs.length} ${stage.status === 'skipped' ? 'skipped' : 'passed'}`
                : `${done}/${stage.jobs.length}`,
            {cls: 'glp-stage-count glp-num', dim: true}));
        let chevron = null;
        if (settled) {
            chevron = new St.Icon({
                icon_name: showJobs ? 'pan-down-symbolic' : 'pan-end-symbolic',
                style_class: 'glp-chevron',
                y_align: CENTER,
            });
            chevron.opacity = DIM;
            row.add_child(chevron);
        }
        head.set_child(row);
        block.add_child(head);

        const jobsBox = new St.BoxLayout({orientation: VERTICAL, visible: showJobs});
        for (const job of stage.jobs)
            jobsBox.add_child(this._jobRow(job, now));
        block.add_child(jobsBox);

        if (settled) {
            head.connect('clicked', () => {
                const show = !jobsBox.visible;
                if (show)
                    this._expandedStages.add(key);
                else
                    this._expandedStages.delete(key);
                jobsBox.visible = show;
                chevron.icon_name = show ? 'pan-down-symbolic' : 'pan-end-symbolic';
            });
        }
        return block;
    }

    _jobRow(job, now) {
        const status = C.jobStatus(job);
        const btn = new St.Button({
            style_class: 'popup-menu-item glp-job',
            can_focus: true,
            x_expand: true,
            accessible_name: `Job ${job.name}, ${C.statusMeta(status).label}`,
        });
        const row = new St.BoxLayout({x_expand: true});
        row.add_child(makeStatusIcon(status, 'glp-job-icon'));
        row.add_child(makeLabel(job.name, {cls: 'glp-job-name', expand: true}));
        const dur = C.formatDuration(C.jobElapsed(job, now));
        if (dur !== '')
            row.add_child(makeLabel(dur, {cls: 'glp-job-duration glp-num', dim: true}));
        btn.set_child(row);
        btn.connect('clicked', () => this._open(job.web_url));
        return btn;
    }

    // ── small building blocks ──────────────────────────────────────────

    _open(url) {
        this.menu.close();
        openUrl(url);
    }

    _iconButton(iconName, name, callback) {
        const btn = new St.Button({
            style_class: 'icon-button glp-icon-button',
            can_focus: true,
            accessible_name: name,
            child: new St.Icon({icon_name: iconName}),
        });
        btn.connect('clicked', callback);
        return btn;
    }

    _pillButton(text, iconName, callback) {
        const btn = new St.Button({style_class: 'button glp-pill', can_focus: true});
        const row = new St.BoxLayout({style_class: 'glp-pill-box'});
        row.add_child(new St.Icon({icon_name: iconName, style_class: 'glp-pill-icon'}));
        btn._glpLabel = new St.Label({text, y_align: CENTER});
        row.add_child(btn._glpLabel);
        btn.set_child(row);
        btn.connect('clicked', callback);
        return btn;
    }

    _placeholder(iconName, title, body = null) {
        const box = new St.BoxLayout({orientation: VERTICAL, style_class: 'glp-placeholder'});
        const icon = new St.Icon({icon_name: iconName, style_class: 'glp-placeholder-icon', x_align: CENTER});
        icon.opacity = DIM;
        box.add_child(icon);
        const t = makeLabel(title, {cls: 'glp-placeholder-title'});
        t.x_align = CENTER;
        box.add_child(t);
        if (body !== null) {
            const b = makeLabel(body, {cls: 'glp-placeholder-body', dim: true, wrap: true});
            b.clutter_text.line_alignment = Pango.Alignment.CENTER;
            box.add_child(b);
        }
        return box;
    }

    _errorBanner(message) {
        const box = new St.BoxLayout({style_class: 'glp-error'});
        box.add_child(new St.Icon({
            icon_name: 'dialog-warning-symbolic',
            style_class: 'glp-error-icon glp-c-failed',
            y_align: Clutter.ActorAlign.START,
        }));
        const texts = new St.BoxLayout({orientation: VERTICAL, x_expand: true});
        texts.add_child(makeLabel('Refresh failed — showing last known state', {cls: 'glp-error-title'}));
        texts.add_child(makeLabel(message, {cls: 'glp-error-body', dim: true, wrap: true}));
        box.add_child(texts);
        return box;
    }
});

export default class PipelinesExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._mrGicon = Gio.FileIcon.new(
            Gio.File.new_for_path(`${this.path}/icons/glp-merge-request-symbolic.svg`));
        this._source = null;

        this._profileSlots = new Map();
        this._activeSlot = null;
        this._indicator = new PipelineIndicator(this, this._settings, this._mrGicon);
        Main.panel.addToStatusArea('gitlab-mr-pipelines', this._indicator);

        this._settingsChangedId = this._settings.connect('changed', (_s, key) => {
            if (['profiles', 'active-profile', 'host', 'token'].includes(key))
                this._syncProfiles();
            else if (key === 'show-panel-count')
                this._indicator._renderPanel();
            else if (['stale-after-days', 'merged-window-days', 'poll-interval'].includes(key))
                this.refreshProfile();
        });
        this._syncProfiles();

        console.log('[gitlab-mr-pipelines] enabled');
    }

    selectProfile(id) {
        if (this._activeSlot?.profile.id !== id)
            this._settings.set_string('active-profile', id);
    }

    refreshProfile() {
        this._activeSlot?.watcher.refreshNow();
    }

    _syncProfiles() {
        const profiles = getProfiles(this._settings);
        const active = getActiveProfile(this._settings, profiles);
        const previous = this._activeSlot;
        const slots = new Map();
        for (const profile of profiles) {
            const old = this._profileSlots.get(profile.id);
            const identity = JSON.stringify([
                profile.provider, profile.host, profile.username, profile.credential, profile.token,
            ]);
            if (old?.identity === identity) {
                old.profile = profile;
                slots.set(profile.id, old);
                continue;
            }

            const watcher = new Watcher(this._settings, profile);
            const slot = {profile, identity, watcher};
            watcher.onUpdate = data => {
                if (this._activeSlot === slot)
                    this._indicator.update(data);
            };
            watcher.onNotify = (title, body, url) => {
                if (this._activeSlot === slot)
                    this._notify(title, `${slot.profile.name} · ${body}`, url);
            };
            slots.set(profile.id, slot);
        }

        this._activeSlot = slots.get(active?.id) ?? null;
        this._profileSlots = slots;
        this._indicator.setProfiles(profiles, active?.id);
        if (previous !== this._activeSlot) {
            previous?.watcher.stop();
            this._indicator.setProfile(active, this._activeSlot?.watcher.data ?? null);
            this._activeSlot?.watcher.start();
        } else if (active !== null) {
            this._indicator._profile = active;
            this._indicator._renderPanel();
        }
    }

    // Own notification source so a click opens the MR / failing job, instead
    // of Main.notify's inert banner.
    _notify(title, body, url = null) {
        try {
            if (this._source === null) {
                this._source = new MessageTray.Source({
                    title: 'CI Pipelines',
                    icon: this._mrGicon,
                });
                this._source.connect('destroy', () => {
                    this._source = null;
                });
                Main.messageTray.add(this._source);
            }
            const n = new MessageTray.Notification({source: this._source, title, body});
            if (url !== null) {
                n.connect('activated', () => openUrl(url));
                n.addAction('Open', () => openUrl(url));
            }
            this._source.addNotification(n);
        } catch (err) {
            console.error(`[gitlab-mr-pipelines] notification failed: ${err.message}`);
            Main.notify(title, body);
        }
    }

    disable() {
        if (this._settingsChangedId !== 0) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = 0;
        }
        this._activeSlot?.watcher.stop();
        this._activeSlot = null;
        this._profileSlots.clear();
        this._indicator?.destroy();
        this._indicator = null;
        this._source?.destroy();
        this._source = null;
        this._mrGicon = null;
        this._settings = null;

        console.log('[gitlab-mr-pipelines] disabled');
    }
}

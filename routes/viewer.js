// ============================================================
// ShowPilot — Viewer API
// Public endpoints consumed by the viewer page (browser).
// Enforces all viewer-side safeguards configured in admin.
// ============================================================

const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const config = require('../lib/config-loader');
const { db, getConfig, getNowPlaying, getActiveViewerCount, getSequenceByName, getSequenceLabel, listDisplayMode, castTiebreakVote, logVote, logVoteChange, getNextUp,
        addRaceTap, getRaceTapCounts, resetRaceTaps, getRaceLeader, setBaselineNext , updateConfig } = require('../lib/db');
const { bustCoverUrl } = require('../lib/cover-art');
const categories = require('../lib/categories');
const { progressBarConfig } = require('../lib/progress-bar');
const visitorMessages = require('../lib/visitor-messages');
const showButtons = require('../lib/show-buttons');

function ensureViewerToken(req, res) {
  let token = req.cookies[config.sessionCookieName + '_viewer'];
  if (!token) {
    token = crypto.randomBytes(16).toString('hex');
    res.cookie(config.sessionCookieName + '_viewer', token, {
      httpOnly: true,
      sameSite: 'lax',
      // Auto-set secure flag when served over HTTPS. Same logic as admin
      // session cookie — req.secure respects Express's trust proxy.
      secure: !!req.secure,
      maxAge: 1000 * 60 * 60 * 24 * 365,
    });
  }
  return token;
}

function hashIp(ip) {
  return crypto.createHash('sha256').update(ip || '').digest('hex').substring(0, 16);
}

function getClientIp(req) {
  // Use req.ip, which Express derives correctly based on the trustProxy
  // setting in config.js. Reading x-forwarded-for directly here would let
  // any viewer spoof their IP on a direct-exposure deployment, bypassing
  // the admin IP block list.
  return req.ip;
}

// True if the client is on the same private LAN as FPP. Used to decide
// whether we can hand them a 192.168.x.x daemon URL or whether they need
// to go through our public proxy.
//
// Considered "same LAN" if:
//   - FPP host is a private/local IP (RFC 1918 / loopback / link-local), AND
//   - the client IP is also a private/local IP.
// Public-internet visitors get the proxy fallback only.
function isPrivateIp(ip) {
  if (!ip) return false;
  // Strip IPv6-mapped IPv4 prefix
  const v = ip.replace(/^::ffff:/, '');
  if (v === '127.0.0.1' || v === '::1' || v === 'localhost') return true;
  if (v.startsWith('10.')) return true;
  if (v.startsWith('192.168.')) return true;
  if (v.startsWith('169.254.')) return true; // link-local
  // 172.16.0.0 – 172.31.255.255
  const m = v.match(/^172\.(\d+)\./);
  if (m) {
    const second = parseInt(m[1], 10);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

function distanceMiles(lat1, lng1, lat2, lng2) {
  const R = 3958.7613;
  const toRad = (v) => (v * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function ipIsBlocked(cfg, ip) {
  if (!cfg.blocked_ips) return false;
  const list = cfg.blocked_ips.split(',').map(s => s.trim()).filter(Boolean);
  return list.includes(ip);
}

function isSequenceHidden(seq, cfg) {
  if (!cfg.hide_sequence_after_played || cfg.hide_sequence_after_played === 0) return false;
  if (!seq.last_played_at) return false;
  return seq.plays_since_hidden < cfg.hide_sequence_after_played;
}

// Cooldown check (v0.3.2+; tiered with songs or minutes since v0.5.100,
// see lib/cooldown.js). Returns null when the song can be picked, otherwise
// { unit, left, until? }. Purely query-time: it stops being true once
// enough songs have played or enough time has passed.
function sequenceCooldown(seq, cfg) {
  return require('../lib/cooldown').status(seq, cfg || getConfig());
}
// Rejection for a vote / request on a cooling-down song.
function cooldownRejection(st) {
  const cd = require('../lib/cooldown');
  return {
    error: cd.message(st),
    cooldown: { unit: st.unit, left: st.left, text: cd.describe(st) },
    cooldown_until: st.until || null,
  };
}

// The GPS check applies to this request: it's turned on, and the caller isn't
// a signed-in admin with "Signed-in admins skip location checks" on. That lets
// the show owner test requests and votes from anywhere by signing in to the
// admin on the same phone. The access code still applies to everyone.
function gpsCheckApplies(req, cfg) {
  return !!cfg.check_viewer_present && cfg.viewer_present_mode === 'GPS'
    && !require('../lib/admin-session').skipsLocationChecks(req, cfg);
}

function viewerPresenceCheck(req, cfg) {
  // GPS check (can be skipped for signed-in admins, see gpsCheckApplies)
  if (gpsCheckApplies(req, cfg)) {
    if (!cfg.show_latitude || !cfg.show_longitude) {
      return { ok: false, error: 'Show location not configured on server' };
    }
    const lat = parseFloat(req.body?.viewerLat ?? req.query?.lat);
    const lng = parseFloat(req.body?.viewerLng ?? req.query?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return { ok: false, error: 'Location required to vote/request. Please allow location access.' };
    }
    const dist = distanceMiles(cfg.show_latitude, cfg.show_longitude, lat, lng);
    if (dist > cfg.check_radius_miles) {
      return { ok: false, error: `You must be within ${require('../lib/units').formatMiles(cfg.check_radius_miles, cfg)} of the show to interact.` };
    }
  }
  // Location code (v0.5.26+)
  if (cfg.location_code_enabled) {
    const submitted = (req.body?.locationCode ?? '').toString().trim();
    const expected  = (cfg.location_code ?? '').toString().trim();
    if (expected && submitted !== expected) {
      return { ok: false, error: 'Invalid or missing access code.', invalidLocationCode: true };
    }
  }
  return { ok: true };
}

function runSafeguards(req, res, requiredMode) {
  const cfg = getConfig();
  if (cfg.viewer_control_mode === 'LISTEN') {
    res.status(400).json({ error: 'Requests and voting are closed for now. You can still listen along!', listenOnly: true });
    return null;
  }
  if (cfg.viewer_control_mode !== requiredMode) {
    res.status(400).json({ error: `${requiredMode.toLowerCase()} is not currently enabled` });
    return null;
  }
  const ip = getClientIp(req);
  if (ipIsBlocked(cfg, ip)) {
    res.status(403).json({ error: 'Your IP has been blocked' });
    return null;
  }
  const presence = viewerPresenceCheck(req, cfg);
  if (!presence.ok) {
    res.status(403).json({ error: presence.error, invalidLocationCode: !!presence.invalidLocationCode });
    return null;
  }
  return cfg;
}

// GET /api/time
// ============================================================
// Lightweight time endpoint for NTP-style clock sync. The viewer
// calls this in bursts of 3-5 to estimate clock skew between phone
// and server with ~10-20ms accuracy. The implementation is deliberately
// minimal — no auth, no DB, no logging — to minimize server-side
// processing latency, which would otherwise corrupt the round-trip
// time measurement and skew the offset calculation.
//
// Why this matters: phones' Date.now() can be off from real time by
// hundreds of ms or more, especially after waking from sleep, and
// each phone is off by a different amount. Without accurate clock
// sync, two phones aligning to "FPP position + elapsed since update"
// drift apart because they each compute "elapsed" using their own
// (wrong) clocks. With this endpoint, both phones derive an accurate
// server-time reference and align to the same target.
router.get('/time', (req, res) => {
  res.json({ t: Date.now() });
});

// Numbers for the "Top Songs" and "Tonight's Stats" blocks (v0.5.111).
// Song names and counts only — nothing about who picked what.
router.get('/page-stats', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(require('../lib/page-stats').get());
});

router.get('/state', (req, res) => {
  // Per visitor (each queue entry's `mine`), so no cache in between may keep it.
  res.set('Cache-Control', 'no-store');
  const cfg = getConfig();
  const nowPlaying = getNowPlaying();
  const activeViewers = getActiveViewerCount();

  const allSequences = db.prepare(`
    SELECT id, name, display_name, artist, category, image_url, badge,
           duration_seconds, votable, jukeboxable,
           last_played_at, plays_since_hidden, cooldown_minutes, cooldown, cooldown_cleared_at
    FROM sequences
    WHERE visible = 1 AND active = 1 AND is_psa = 0
    ORDER BY display_order, display_name
  `).all();

  const { bustSequenceCovers } = require('../lib/cover-art');
  // Filter sequences the viewer shouldn't see right now:
  //   1. count-based hide rule (hide_sequence_after_played) — pre-existing
  //   2. per-sequence cooldown (v0.3.2+) — sequence in cooldown drops out
  //      of the response entirely so user-authored viewer templates don't
  //      need to know about cooldown. They just render whatever's in the
  //      list. When the cooldown expires, the sequence reappears on the
  //      next poll.
  // Both rules can apply independently — a sequence can be hidden by
  // either or both.
  //
  // cooldown_minutes is used internally by the cooldown filter but isn't
  // needed by the viewer client. Strip it so we don't ship configuration
  // state to anonymous users. last_played_at and plays_since_hidden
  // were already exposed to viewers pre-v0.3.2 and we keep them for
  // backward compat with custom templates.
  //   3. disabled categories — applyCategoryView drops them and
  //      groups the remainder into category order for header rendering.
  //   4. cooldown (v0.5.100): with "keep cooling-down songs on the page"
  //      they stay, carrying { cooldown: { unit, left, text } } so the page
  //      can mark them; otherwise they drop out as before.
  const sequences = bustSequenceCovers(
    require('../lib/cooldown').applyToList(
      categories.applyCategoryView(allSequences, cfg).filter(s => !isSequenceHidden(s, cfg)), cfg)
      .map(({ cooldown_minutes, cooldown, cooldown_cleared_at, ...rest }) => (cooldown && typeof cooldown === 'object' ? { ...rest, cooldown } : rest))
  );

  const voteCounts = db.prepare(`
    SELECT sequence_name, COUNT(*) AS count FROM votes WHERE round_id = ? GROUP BY sequence_name
  `).all(cfg.current_voting_round);

  // Queue: all unplayed entries, ordered by request time. This now includes
  // entries currently handed off to the plugin (handed_off_at IS NOT NULL,
  // played=0). The currently-playing viewer request will be the first such
  // entry; everything after it is genuinely "queued behind."
  const queueAll = db.prepare(`
    SELECT id, sequence_name, requested_at, handed_off_at, viewer_token FROM jukebox_queue
    WHERE played = 0 ORDER BY requested_at ASC, id ASC
  `).all();

  // Filter out the currently-playing entry from the queue display: only the
  // request handed to the show player, not other waiting requests for the
  // same song (a second visitor's copy plays later and stays listed).
  // Each entry says whether it's the caller's own request (`mine`, for the
  // remove button); the token itself never leaves the server. The cookie is
  // only read here, never created: a phone without one has no requests.
  const nowPlayingName = nowPlaying.sequence_name || null;
  const callerToken = req.cookies[config.sessionCookieName + '_viewer'] || null;
  const queue = queueAll
    .filter(q => !(q.sequence_name === nowPlayingName && q.handed_off_at))
    .map(({ viewer_token, ...rest }) => ({ ...rest, mine: !!callerToken && viewer_token === callerToken }));

  const nextUp = getNextUp(cfg, nowPlayingName);

  // Now-playing timer support (v0.5.9+):
  // The {NOW_PLAYING_TIMER} placeholder in viewer templates needs two
  // pieces of info to render a countdown: when the song started and how
  // long the song is. started_at is stored as UTC text in SQLite
  // ("YYYY-MM-DD HH:MM:SS" with no zone marker); convert to ISO with
  // explicit Z so the client's Date parser treats it as UTC. We look up
  // duration with a direct query rather than searching the visible
  // sequences list because the now-playing track might be a PSA, hidden,
  // or in cooldown — all of which are filtered out. The timer should
  // still tick for those.
  let nowPlayingStartedAtIso = null;
  let nowPlayingDurationSeconds = null;
  if (nowPlaying.sequence_name && nowPlaying.started_at) {
    nowPlayingStartedAtIso = nowPlaying.started_at.replace(' ', 'T') + 'Z';
    const npRow = db.prepare(
      `SELECT duration_seconds FROM sequences WHERE name = ? LIMIT 1`
    ).get(nowPlaying.sequence_name);
    if (npRow && npRow.duration_seconds) {
      nowPlayingDurationSeconds = npRow.duration_seconds;
    }
  }

  // Display names/cover for the labels, looked up directly — see
  // getSequenceLabel (the playing song is usually not in `sequences`).
  const npLabel = getSequenceLabel(nowPlaying.sequence_name);
  const nextLabel = getSequenceLabel(nextUp);

  res.json({
    showName: cfg.show_name,
    viewerControlMode: cfg.viewer_control_mode,
    // Song list layout to show: the mode itself, or in Listen Only the last
    // active mode's layout (v0.33.249+).
    listDisplayMode: listDisplayMode(cfg),
    nowPlaying: nowPlaying.sequence_name || null,
    nowPlayingDisplayName: npLabel.displayName,
    nowPlayingArtist: nowPlaying.sequence_name ? (npLabel.artist || '') : '',
    nowPlayingImageUrl: npLabel.imageUrl ? bustCoverUrl(npLabel.imageUrl) : null,
    nextScheduledDisplayName: nextLabel.displayName,
    nextScheduledImageUrl: nextLabel.imageUrl ? bustCoverUrl(nextLabel.imageUrl) : null,
    nextScheduledArtist: nextUp ? (nextLabel.artist || '') : '',
    nowPlayingStartedAtIso,
    nowPlayingDurationSeconds,
    // Server clock (viewer clock-offset estimate for {NOW_PLAYING_TIMER} and
    // the progress bar) and the progress bar settings, so admin changes reach
    // open pages without a reload.
    serverNowMs: Date.now(),
    progressBar: progressBarConfig(cfg),
    messages: visitorMessages.viewerState(cfg, nowPlaying), // v0.5.91: visitor message box
    showButtons: showButtons.viewerState(cfg, nowPlaying), // v0.5.124: {SHOW_BUTTONS}
    nextScheduled: nextUp,
    activeViewers,
    sequences,
    // Category headers: rf-compat emits a header row whenever
    // `category` changes between consecutive sequences (list arrives pre-grouped).
    categoryHeaders: categories.headersEnabled(cfg),
    uncategorizedLabel: categories.uncategorizedLabel(cfg),
    voteCounts,
    queue,
    // false for a signed-in admin when admins skip location checks, so their
    // page doesn't ask for location
    requiresLocation: gpsCheckApplies(req, cfg),
    requiresLocationCode: cfg.location_code_enabled === 1,
    // Vote shifting (v0.5.6+): mirror of bootstrap allowVoteChange so an
    // admin toggling this mid-show propagates to viewers without a reload.
    allowVoteChange: cfg.allow_vote_change === 1,
    // Current voting round id. Viewers track this so they can detect a
    // round change (server advanced past their last vote) and clear
    // their local hasVoted flag. This is the "last-write-wins" backup
    // for the voteReset socket event, which can be missed when mobile
    // devices background-suspend or briefly drop network. Without it,
    // "You've already voted" persists across rounds until manual refresh.
    currentVotingRound: cfg.current_voting_round,
    // Visitors can remove their own waiting requests right now: the setting
    // is on and the show is taking requests (not Listen Only).
    viewerCancel: viewerCancelOpen(cfg),
    // Tiebreak state (v0.24.0+) — viewers use this to render the
    // tiebreak banner when reconnecting mid-tiebreak (e.g. someone
    // opened the page after the tiebreakStarted socket event already
    // fired). Empty/false when no tiebreak active.
    tiebreak: cfg.tiebreak_active === 1 ? {
      candidates: (cfg.tiebreak_candidates || '').split(',').map(s => s.trim()).filter(Boolean),
      // Absolute deadline timestamp (ISO server time). Viewer computes
      // remaining = deadline - now using its server-time offset from
      // burst clock sync, so the displayed countdown is accurate
      // regardless of network/render lag.
      deadlineAtIso: cfg.tiebreak_deadline_at,
      startedAtIso: cfg.tiebreak_started_at,
    } : null,
    // Race mode state (v0.33.155+)
    race: cfg.viewer_control_mode === 'RACE' ? {
      active: cfg.race_active === 1,
      endsAt: cfg.race_ends_at || null,
      winner: cfg.race_winner || null,
      targetTaps: cfg.race_target_taps || 0,
      tapCounts: getRaceTapCounts(),
    } : null,
  });
});

// POST /api/message (v0.33.250+, lib/visitor-messages.js)
// A visitor's message to the show owner. Body: { message, name?, locationCode?,
// viewerLat?, viewerLng? }. Same IP block list and access code / GPS checks as
// voting and requests (when those are on); the module applies the on/off and
// show-hours setting, rate limits and the word filter. Messages are never
// shown on any public page.
router.post('/message', (req, res) => {
  const cfg = getConfig();
  const ip = getClientIp(req);
  if (ipIsBlocked(cfg, ip)) return res.status(403).json({ error: 'Your IP has been blocked', reason: 'failed' });
  if (cfg.visitor_messages_enabled !== 1) return res.status(400).json({ error: 'Messages are closed right now.', reason: 'closed' });
  const presence = viewerPresenceCheck(req, cfg);
  if (!presence.ok) {
    return res.status(403).json({ error: presence.error, invalidLocationCode: !!presence.invalidLocationCode, reason: 'location' });
  }
  const token = ensureViewerToken(req, res);
  const body = req.body || {};
  let result;
  try {
    result = visitorMessages.submit(cfg, getNowPlaying(), {
      text: typeof body.message === 'string' ? body.message : '',
      name: typeof body.name === 'string' ? body.name : '',
      viewerToken: token,
      ip,
      allowPublic: body.public === true, // "show my message on this page" (message wall)
    });
  } catch (e) {
    console.error('[messages] submit failed:', e && e.message);
    return res.status(500).json({ error: 'Could not send your message. Please try again.', reason: 'failed' });
  }
  if (!result.ok) {
    if (result.retryAfterSeconds) res.set('Retry-After', String(result.retryAfterSeconds));
    return res.status(result.status).json({ error: result.error, reason: result.reason, retryAfterSeconds: result.retryAfterSeconds });
  }
  // No socket broadcast: there's no admin-only room, and the count is
  // private. Admin pages pick it up from /api/admin/stats (polled every 5 s).
  res.json({ ok: true, onWall: !!result.onWall, needsApproval: !!result.needsApproval });
});

// POST /api/show-button (v0.5.124+, lib/show-buttons.js)
// A visitor pressed one of the show buttons. Body: { id, locationCode?,
// viewerLat?, viewerLng? }. Same IP block list and access code / GPS checks
// as voting and requests (when those are on); the module checks the button's
// cooldown, the visitor's gap between presses and a show-wide cap, then
// queues it for the plugin. Every open page gets the new cooldown at once.
router.post('/show-button', (req, res) => {
  const cfg = getConfig();
  const ip = getClientIp(req);
  if (ipIsBlocked(cfg, ip)) return res.status(403).json({ error: 'Your IP has been blocked' });
  if (cfg.show_buttons_enabled !== 1) return res.status(400).json({ error: 'The show buttons are off right now.', closed: true });
  const presence = viewerPresenceCheck(req, cfg);
  if (!presence.ok) return res.status(403).json({ error: presence.error, invalidLocationCode: !!presence.invalidLocationCode });
  const token = ensureViewerToken(req, res);
  const np = getNowPlaying();
  const r = showButtons.press((req.body || {}).id, cfg, np, { viewer: showButtons.viewerHash(token, '') });
  if (!r.ok) {
    if (r.waitMs) res.set('Retry-After', String(Math.ceil(r.waitMs / 1000)));
    return res.status(r.status || 400).json({ error: r.error, waitMs: r.waitMs || 0, viewerWait: !!r.viewerWait, closed: !!r.closed });
  }
  const io = req.app.get('io');
  if (io) io.emit('showButtonsUpdate', showButtons.viewerState(cfg, np));
  res.json({ ok: true });
});

router.post('/heartbeat', (req, res) => {
  const token = ensureViewerToken(req, res);
  const ip = getClientIp(req);
  const ipHash = hashIp(ip);
  const ua = (req.headers['user-agent'] || '').substring(0, 255);

  // An admin's browser (e.g. a viewer tab left open) isn't a viewer.
  if (require('../lib/admin-viewers').isAdminViewerToken(token)) return res.json({ ok: true, token });

  // The page's script is running, so its page load was a real visit.
  require('../lib/visit-tracking').confirmVisit(req, db);

  db.prepare(`
    INSERT INTO active_viewers (viewer_token, last_seen, ip_hash, user_agent)
    VALUES (?, CURRENT_TIMESTAMP, ?, ?)
    ON CONFLICT(viewer_token) DO UPDATE SET
      last_seen = CURRENT_TIMESTAMP,
      ip_hash = excluded.ip_hash
  `).run(token, ipHash, ua);

  res.json({ ok: true, token });
});

router.post('/vote', (req, res) => {
  const cfg = runSafeguards(req, res, 'VOTING');
  if (!cfg) return;

  const { sequenceName } = req.body || {};
  if (!sequenceName) return res.status(400).json({ error: 'Missing sequenceName' });

  const seq = getSequenceByName(sequenceName);
  if (!seq) return res.status(404).json({ error: 'Unknown sequence' });
  if (!seq.votable || seq.is_psa || seq.active === 0) return res.status(400).json({ error: 'Sequence is not votable' });
  if (categories.isCategoryDisabled(seq.category, cfg)) {
    return res.status(400).json({ error: 'That sequence is not available right now.' });
  }
  if (isSequenceHidden(seq, cfg)) {
    return res.status(400).json({ error: 'That sequence was recently played. Try another.' });
  }
  const cooldownV = sequenceCooldown(seq, cfg);
  if (cooldownV) return res.status(400).json(cooldownRejection(cooldownV));

  // Repeat blockers (v0.4.7+): block votes for the currently-playing song
  // or the one already winning the round (which would otherwise be next up).
  // For the "next up" case in voting, the highest-vote sequence is what
  // gets handed to FPP — checking the top of the tally matches /state.
  const npV = getNowPlaying();
  if (cfg.block_vote_currently_playing && npV.sequence_name === seq.name) {
    return res.status(409).json({ error: 'That song is playing right now. Try another.' });
  }
  if (cfg.block_vote_next_up) {
    const nextUp = getNextUp(cfg, npV.sequence_name || null);
    if (nextUp && nextUp === seq.name) {
      return res.status(409).json({ error: 'That song is already up next. Try another.' });
    }
  }

  const token = ensureViewerToken(req, res);

  // Vote shifting (v0.5.6+):
  // When prevent_multiple_votes=1 AND allow_vote_change=1, a second vote in
  // the same round REPLACES the user's prior vote. Same effective limit (one
  // vote per viewer per round), just lets them change their mind. We track
  // whether this was an insert or a shift so the client can show appropriate
  // feedback ("Vote changed!" vs. "Vote cast!"), and so we don't double-count
  // for PSA interaction tracking — a shift is still ONE interaction.
  let shifted = false;
  let sameVote = false;
  if (cfg.prevent_multiple_votes) {
    const prior = db.prepare(
      `SELECT id, sequence_name FROM votes WHERE viewer_token = ? AND round_id = ? LIMIT 1`
    ).get(token, cfg.current_voting_round);
    if (prior) {
      if (!cfg.allow_vote_change) {
        return res.status(409).json({ error: 'You have already voted this round' });
      }
      // Vote-change is on. If the user clicked the same song they already
      // voted for, treat as a no-op (don't churn the row, don't emit a
      // misleading "vote changed" signal). Otherwise atomically swap.
      if (prior.sequence_name === seq.name) {
        sameVote = true;
      } else {
        // Atomic delete-then-insert in a transaction so concurrent voteUpdate
        // emissions never see "user has zero votes mid-shift."
        const swap = db.transaction(() => {
          db.prepare(`DELETE FROM votes WHERE id = ?`).run(prior.id);
          db.prepare(`
            INSERT INTO votes (sequence_id, sequence_name, viewer_token, round_id)
            VALUES (?, ?, ?, ?)
          `).run(seq.id, seq.name, token, cfg.current_voting_round);
          logVoteChange(token, cfg.current_voting_round, seq.name);
        });
        try {
          swap();
        } catch (e) {
          if (String(e.message).includes('UNIQUE')) {
            // Shouldn't happen — we just deleted the conflicting row in the
            // same txn — but handle defensively.
            return res.status(409).json({ error: 'Vote conflict, please retry' });
          }
          throw e;
        }
        shifted = true;
      }
    }
  }

  if (!shifted && !sameVote) {
    try {
      db.prepare(`
        INSERT INTO votes (sequence_id, sequence_name, viewer_token, round_id)
        VALUES (?, ?, ?, ?)
      `).run(seq.id, seq.name, token, cfg.current_voting_round);
      logVote(token, cfg.current_voting_round, seq.name);
    } catch (e) {
      if (String(e.message).includes('UNIQUE')) {
        return res.status(409).json({ error: 'You have already voted this round' });
      }
      throw e;
    }
  }

  // Diagnostic logging — emitted at info level so it shows up in pm2 logs.
  // Helps debug "votes always show 0" reports by confirming what was written.
  // Counts include all rounds for this token+sequence so we can spot if a
  // vote went into the wrong round_id (e.g. round was advanced unexpectedly).
  try {
    const totalForRound = db.prepare(
      `SELECT COUNT(*) AS n FROM votes WHERE round_id = ?`
    ).get(cfg.current_voting_round).n;
    const totalForSeq = db.prepare(
      `SELECT COUNT(*) AS n FROM votes WHERE sequence_name = ? AND round_id = ?`
    ).get(seq.name, cfg.current_voting_round).n;
    const action = sameVote ? 'same' : (shifted ? 'shift' : 'insert');
    console.log(`[vote:${action}] seq="${seq.name}" round=${cfg.current_voting_round} token=${(token||'').slice(0,8)} → seq_total=${totalForSeq} round_total=${totalForRound}`);
  } catch (e) {
    console.warn('[vote] diagnostic logging failed:', e.message);
  }

  // Don't double-count for PSA on a shift — it's the same user changing their
  // mind, not a new interaction. Same-vote no-op also doesn't count.
  if (!shifted && !sameVote) {
    db.prepare(`UPDATE config SET interactions_since_last_psa = interactions_since_last_psa + 1 WHERE id = 1`).run();
  }

  const io = req.app.get('io');
  if (io) {
    const counts = db.prepare(
      `SELECT sequence_name, COUNT(*) AS count FROM votes WHERE round_id = ? GROUP BY sequence_name`
    ).all(cfg.current_voting_round);
    io.emit('voteUpdate', { counts });
  }

  res.json({ ok: true, shifted, sameVote });
});

// ============================================================
// POST /api/tiebreak-vote
// ============================================================
// Casts a vote during an active tiebreak. Separate from /vote because
// the validation is different (must be a candidate; main-round voters
// allowed; uses tiebreak_votes table) and because the success response
// triggers a different toast on the client. Body: { sequenceName }.
router.post('/tiebreak-vote', (req, res) => {
  const cfg = runSafeguards(req, res, 'VOTING');
  if (!cfg) return;

  if (cfg.tiebreak_active !== 1) {
    return res.status(400).json({ error: 'No tiebreak in progress' });
  }
  const candidates = (cfg.tiebreak_candidates || '')
    .split(',').map(s => s.trim()).filter(Boolean);
  const { sequenceName } = req.body || {};
  if (!sequenceName) return res.status(400).json({ error: 'Missing sequenceName' });
  if (!candidates.includes(sequenceName)) {
    return res.status(400).json({ error: 'That sequence is not a tiebreak candidate' });
  }

  const seq = getSequenceByName(sequenceName);
  if (!seq) return res.status(404).json({ error: 'Unknown sequence' });

  const token = ensureViewerToken(req, res);
  const result = castTiebreakVote(token, sequenceName, cfg.current_voting_round, candidates);
  if (result === 'duplicate') {
    return res.status(409).json({ error: 'You have already voted in this tiebreak' });
  }
  if (result === 'invalid_candidate') {
    return res.status(400).json({ error: 'Invalid tiebreak candidate' });
  }

  // Diagnostic logging — mirror the main /vote endpoint.
  try {
    const totalForRound = db.prepare(
      `SELECT COUNT(*) AS n FROM tiebreak_votes WHERE round_id = ?`
    ).get(cfg.current_voting_round).n;
    console.log(`[tiebreak-vote] seq="${seq.name}" round=${cfg.current_voting_round} token=${(token||'').slice(0,8)} → tiebreak_round_total=${totalForRound}`);
  } catch (e) {
    console.warn('[tiebreak-vote] diagnostic logging failed:', e.message);
  }

  // Broadcast updated tiebreak vote tallies so connected viewers see
  // the count tick up. Combined with main-round counts on the client
  // side for the final score display.
  const io = req.app.get('io');
  if (io) {
    const tbCounts = db.prepare(
      `SELECT sequence_name, COUNT(*) AS count FROM tiebreak_votes WHERE round_id = ? GROUP BY sequence_name`
    ).all(cfg.current_voting_round);
    io.emit('tiebreakVoteUpdate', { counts: tbCounts });
  }

  res.json({ ok: true });
});

// ============================================================
// Race mode tap (v0.33.155+)
// POST /api/race/tap  { sequenceName }
// No uniqueness restriction — one viewer can tap many times.
// ============================================================

// Race timer handle. One global per process — only one race can be active.
let _raceTimerHandle = null;

function clearRaceTimer() {
  if (_raceTimerHandle) {
    clearTimeout(_raceTimerHandle);
    _raceTimerHandle = null;
  }
}

// Called when a winner is decided (timer expiry or target hit).
// Writes the winner to config, emits raceWinner socket event,
// disables tap buttons client-side.
function resolveRace(io, winnerName, winnerDisplayName, winnerArtist, tapCount) {
  clearRaceTimer();
  db.prepare(`UPDATE config SET race_active = 0, race_winner = ? WHERE id = 1`).run(winnerName);
  if (io) {
    io.emit('raceWinner', {
      sequenceName: winnerName,
      displayName:  winnerDisplayName,
      artist:       winnerArtist || '',
      tapCount,
    });
  }
}

// Start a new race: reset taps, write config timestamps, set race_active=1.
// Called by admin reset-race endpoint and automatically on mode switch to RACE.
function startRace(cfg) {
  clearRaceTimer();
  resetRaceTaps();
  const now = new Date();
  let endsAt = null;
  if (!cfg.race_end_on_sequence_end && cfg.race_duration_seconds > 0) {
    endsAt = new Date(now.getTime() + cfg.race_duration_seconds * 1000).toISOString();
  }
  db.prepare(`
    UPDATE config SET
      race_active = 1,
      race_started_at = ?,
      race_ends_at = ?,
      race_winner = NULL
    WHERE id = 1
  `).run(now.toISOString(), endsAt);
  return endsAt;
}

router.post('/race/tap', (req, res) => {
  const cfg = runSafeguards(req, res, 'RACE');
  if (!cfg) return;

  // If a winner is already decided (race ended, waiting for song change), reject taps
  if (cfg.race_winner || !cfg.race_active) {
    return res.status(400).json({ error: 'Race is not active' });
  }

  const { sequenceName } = req.body || {};
  if (!sequenceName) return res.status(400).json({ error: 'sequenceName required' });

  const seq = getSequenceByName(sequenceName);
  if (!seq || !seq.visible || seq.active === 0) return res.status(404).json({ error: 'Sequence not found' });
  if (categories.isCategoryDisabled(seq.category, cfg)) {
    return res.status(404).json({ error: 'Sequence not found' });
  }

  const viewerToken = ensureViewerToken(req, res);
  addRaceTap(sequenceName, viewerToken);

  const counts = getRaceTapCounts();
  const io = req.app.get('io');

  // Compute bars: highest tap count is 100%, others scale from that
  const maxTaps = counts.length > 0 ? counts[0].count : 1;
  const bars = {};
  counts.forEach(r => { bars[r.sequence_name] = Math.round((r.count / maxTaps) * 100); });

  if (io) {
    io.emit('raceTapUpdate', { counts, bars, leadingSequence: counts[0]?.sequence_name || null });
  }

  // Check target-taps win condition
  const targetTaps = cfg.race_target_taps || 0;
  if (targetTaps > 0) {
    const leader = counts[0];
    if (leader && leader.count >= targetTaps) {
      const winSeq = getSequenceByName(leader.sequence_name);
      resolveRace(io, leader.sequence_name, winSeq?.display_name || leader.sequence_name, winSeq?.artist || '', leader.count);
      return res.json({ ok: true, winner: leader.sequence_name });
    }
  }

  res.json({ ok: true });
});

// POST /api/race/start  (admin only via viewer route guard would be wrong — see admin route)
// POST /api/race/reset  (admin-only; see routes/admin.js)


router.post('/jukebox/add', (req, res) => {
  const cfg = runSafeguards(req, res, 'JUKEBOX');
  if (!cfg) return;

  const { sequenceName } = req.body || {};
  if (!sequenceName) return res.status(400).json({ error: 'Missing sequenceName' });

  const seq = getSequenceByName(sequenceName);
  if (!seq) return res.status(404).json({ error: 'Unknown sequence' });
  if (!seq.jukeboxable || seq.is_psa || seq.active === 0) {
    return res.status(400).json({ error: 'Sequence is not available via jukebox' });
  }
  if (categories.isCategoryDisabled(seq.category, cfg)) {
    return res.status(400).json({ error: 'That sequence is not available right now.' });
  }
  if (isSequenceHidden(seq, cfg)) {
    return res.status(400).json({ error: 'That sequence was recently played. Try another.' });
  }
  // Cooldown check (v0.3.2+). The viewer UI already hides cooled-down
  // sequences, but a stale page or a direct API caller could still try
  // to request one — reject server-side too.
  const cooldownJ = sequenceCooldown(seq, cfg);
  if (cooldownJ) return res.status(400).json(cooldownRejection(cooldownJ));

  // Repeat blockers (v0.4.7+): don't let viewers queue the song that's
  // currently playing or the one already lined up next. "Next up" mirrors
  // the same priority order /state computes — first in the jukebox queue
  // if there is one, otherwise FPP's scheduled next.
  const np = getNowPlaying();
  if (cfg.block_request_currently_playing && np.sequence_name === seq.name) {
    return res.status(409).json({ error: 'That song is playing right now. Try another.' });
  }
  if (cfg.block_request_next_up) {
    const nextUp = getNextUp(cfg, np.sequence_name || null);
    if (nextUp && nextUp === seq.name) {
      return res.status(409).json({ error: 'That song is already up next. Try another.' });
    }
  }

  const token = ensureViewerToken(req, res);

  // queueSize, sequence-request-limit and prevent-multiple-requests count
  // every request that hasn't played yet. ShowPilot hands requests to the
  // show player as soon as it asks (often seconds after the tap), and they
  // then wait in its queue; counting only the ones not yet handed over
  // (before v0.33.249) let the queue grow past its limit and let a viewer
  // request again while their first song was still waiting (GitHub #37).

  if (cfg.jukebox_queue_depth > 0) {
    const queueSize = db.prepare(
      `SELECT COUNT(*) AS n FROM jukebox_queue WHERE played = 0`
    ).get().n;
    if (queueSize >= cfg.jukebox_queue_depth) {
      return res.status(409).json({ error: 'The queue is full. Try again later.' });
    }
  }

  if (cfg.jukebox_sequence_request_limit > 0) {
    const seqCount = db.prepare(
      `SELECT COUNT(*) AS n FROM jukebox_queue
       WHERE played = 0 AND sequence_name = ?`
    ).get(seq.name).n;
    if (seqCount >= cfg.jukebox_sequence_request_limit) {
      return res.status(409).json({
        error: `That sequence has been requested the maximum number of times. Try another.`,
        sequenceLimit: true,
      });
    }
  }

  if (cfg.prevent_multiple_requests) {
    const limit = Math.max(1, parseInt(cfg.viewer_request_limit, 10) || 1);
    const existing = db.prepare(
      `SELECT COUNT(*) AS n FROM jukebox_queue
       WHERE viewer_token = ? AND played = 0`
    ).get(token).n;
    if (existing >= limit) {
      const noun = limit === 1 ? 'request' : 'requests';
      return res.status(409).json({
        error: `You already have ${existing} ${noun} in the queue. This show limits each viewer to ${limit} ${noun} at a time — please wait until your current ${noun} ${limit === 1 ? 'plays' : 'play'} before requesting another.`,
        viewerLimit: true,
      });
    }
  }

  // Check emptiness BEFORE the insert so we know if this is the first song
  // added to an otherwise-idle queue (the "clean queue" case).
  const queueWasEmpty = db.prepare(
    `SELECT COUNT(*) AS n FROM jukebox_queue WHERE played = 0`
  ).get().n === 0;

  db.prepare(`
    INSERT INTO jukebox_queue (sequence_id, sequence_name, viewer_token)
    VALUES (?, ?, ?)
  `).run(seq.id, seq.name, token);

  db.prepare(`UPDATE config SET interactions_since_last_psa = interactions_since_last_psa + 1 WHERE id = 1`).run();

  // Snapshot the main-playlist return point as the jukebox baseline so
  // "Up Next" shows the correct song while the jukebox queue plays through.
  const npNow = getNowPlaying();
  if (cfg.interrupt_schedule) {
    // Interrupt mode: FPP resumes the currently-playing song after the queue
    // drains, so the currently-playing song IS the return point.
    // Always overwrite (no queueWasEmpty guard) so a stale baseline from a
    // prior non-interrupt session never silently shows the wrong song.
    if (npNow && npNow.sequence_name) setBaselineNext(npNow.sequence_name);
  } else if (queueWasEmpty) {
    // Non-interrupt mode: jukebox songs play AFTER the current song finishes,
    // so the return point is the next main-playlist song (Song B), not the
    // currently-playing one (Song A, which will have already played).
    // Only set once per session (when the queue was idle) — subsequent adds
    // should not move the return point.
    const npState = db.prepare(
      'SELECT next_sequence_name FROM now_playing WHERE id = 1'
    ).get();
    if (npState && npState.next_sequence_name) {
      setBaselineNext(npState.next_sequence_name);
    }
  }

  const io = req.app.get('io');
  if (io) {
    io.emit('queueUpdated');
    // Push the new "Up Next" immediately so viewers don't wait for the next
    // state poll to see the queue entry appear in the up-next section.
    const np = getNowPlaying();
    const nextUp = getNextUp(cfg, np ? np.sequence_name : null);
    if (nextUp) io.emit('nextScheduled', { sequenceName: nextUp });
  }

  res.json({ ok: true });
});

// ============================================================
// POST /api/jukebox/cancel   { queueId }
// A visitor removes one of their own requests (setting "Let visitors remove
// their own requests", config.jukebox_viewer_cancel). Allowed while the
// request waits in ShowPilot; once it has been handed to the show player
// (handed_off_at set) it is already in the show player's queue and will
// play, so it's locked. Ownership is the viewer cookie /jukebox/add stamped
// on the row.
//
// A tap can arrive just as the show player asks for the next request. The
// DELETE repeats every condition (owner, unplayed, not handed off), so
// whichever of the two the server handles first wins: either the request is
// removed and never handed out, or it was handed out and the visitor is told
// it's on its way. It can't be both, and it can't be neither.
//
// The location checks (GPS / access code) don't apply: the visitor already
// passed them to make the request, and the cookie proves it's theirs.
// ============================================================
function viewerCancelOpen(cfg) {
  return cfg.jukebox_viewer_cancel === 1 && cfg.viewer_control_mode === 'JUKEBOX';
}

// At most CANCEL_LIMIT removals per visitor per minute. Far more than a
// person taking back their own requests; it only stops a script looping
// request + remove, which would otherwise never hit the request limits.
const CANCEL_LIMIT = 20;
const CANCEL_WINDOW_MS = 60_000;
const recentCancels = new Map(); // viewer token → ms of their removals in the window

router.post('/jukebox/cancel', (req, res) => {
  const cfg = getConfig();
  if (cfg.jukebox_viewer_cancel !== 1) {
    return res.status(403).json({ error: 'Removing requests is turned off for this show.', cancelOff: true });
  }
  if (cfg.viewer_control_mode === 'LISTEN') {
    return res.status(400).json({ error: 'Requests are closed for now, so they can\'t be removed.', listenOnly: true });
  }
  if (cfg.viewer_control_mode !== 'JUKEBOX') {
    return res.status(400).json({ error: 'Requests are closed for now, so they can\'t be removed.' });
  }
  if (ipIsBlocked(cfg, getClientIp(req))) return res.status(403).json({ error: 'Your IP has been blocked' });

  const id = parseInt((req.body || {}).queueId, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Missing queueId' });
  const token = req.cookies[config.sessionCookieName + '_viewer'] || null;
  const now = Date.now();
  const recent = token ? (recentCancels.get(token) || []).filter(t => now - t < CANCEL_WINDOW_MS) : [];
  if (recent.length >= CANCEL_LIMIT) {
    return res.status(429).json({ error: 'You\'re removing requests very quickly. Please wait a minute and try again.', tooMany: true });
  }

  const result = db.transaction(() => {
    const row = db.prepare(
      `SELECT id, sequence_name, viewer_token, requested_at, played, handed_off_at FROM jukebox_queue WHERE id = ?`
    ).get(id);
    if (!row || row.played) return { status: 404, error: 'That request is no longer in the queue.', gone: true };
    if (!token || row.viewer_token !== token) return { status: 403, error: 'You can only remove your own requests.', notYours: true };
    if (row.handed_off_at) return { status: 409, error: 'Too late to remove it: that song is already on its way to the show.', locked: true };

    const del = db.prepare(`
      DELETE FROM jukebox_queue
      WHERE id = ? AND viewer_token = ? AND played = 0 AND handed_off_at IS NULL
    `).run(id, token);
    if (del.changes === 0) return { status: 409, error: 'Too late to remove it: that song is already on its way to the show.', locked: true };

    // PSA count ("every N interactions"): a request that's taken back wasn't
    // really an interaction, like a vote that's only changed. Give its count
    // back, unless a PSA has started since the request was made (the count
    // was reset then, so this request is no longer part of it).
    const psaSince = db.prepare(`
      SELECT 1 FROM play_history ph JOIN sequences s ON s.name = ph.sequence_name
      WHERE s.is_psa = 1 AND ph.played_at >= ? LIMIT 1
    `).get(row.requested_at);
    if (!psaSince) {
      db.prepare(`UPDATE config SET interactions_since_last_psa = MAX(0, interactions_since_last_psa - 1) WHERE id = 1`).run();
    }

    // /jukebox/add saved the show's return point for "Up Next". With no
    // request left, and no request or PSA playing right now, nothing is going
    // to interrupt the show, so drop it (in interrupt mode it's the song
    // that's playing now, which would otherwise show as up next).
    const left = db.prepare(`SELECT COUNT(*) AS n FROM jukebox_queue WHERE played = 0`).get().n;
    if (left === 0) {
      const last = db.prepare(`SELECT source FROM play_history ORDER BY id DESC LIMIT 1`).get();
      if (!last || (last.source !== 'request' && last.source !== 'psa')) setBaselineNext(null);
    }
    return { status: 200, sequenceName: row.sequence_name };
  })();

  if (result.status !== 200) {
    const { status, ...body } = result;
    return res.status(status).json(body);
  }
  recent.push(now);
  recentCancels.set(token, recent);
  if (recentCancels.size > 500) for (const [k, ts] of recentCancels) if (!ts.some(t => now - t < CANCEL_WINDOW_MS)) recentCancels.delete(k);
  console.log(`[queue] visitor removed their request "${result.sequenceName}" token=${token.slice(0, 8)}`);

  const io = req.app.get('io');
  if (io) {
    io.emit('queueUpdated');
    const np = getNowPlaying();
    const nextUp = getNextUp(cfg, np ? np.sequence_name : null);
    if (nextUp) io.emit('nextScheduled', { sequenceName: nextUp });
  }
  res.json({ ok: true, removed: result.sequenceName });
});

// ============================================================
// NOW-PLAYING DISPLAY
//
// Provides metadata for the viewer page's now-playing bar:
// title, artist, cover art, elapsed time. Audio routes from
// the original ShowPilot are removed in Lite — FPP's SD card
// can't take the I/O of audio streaming alongside playback.
// External audio (PulseMesh, FM, Icecast) is assumed.
// ============================================================

// Page visuals endpoint — polled by viewer page so admin can toggle
// page snow / decoration / player-bar visibility live without forcing
// a refresh. Cheap: just one config read.
router.get('/visual-config', (req, res) => {
  const cfg = getConfig();
  // showNotPlaying is a non-sticky signal. Toggles freely as FPP starts/
  // stops between songs without forcing viewers to refresh.
  //
  // Threshold rationale: the plugin POSTs /api/plugin/position every ~1s
  // while a sequence is playing, and that handler bumps now_playing.last_updated.
  // 10s = ~10 missed position reports before we say "not playing" — comfortable
  // margin against transient network blips while still going stale within
  // seconds when FPP idles, the plugin hangs, or the network partitions.
  // (When FPP cleanly transitions to idle, the plugin POSTs /playing with an
  // empty sequence, which sets sequence_name = NULL and trips the first
  // branch below — instant, doesn't wait for the threshold.)
  let showNotPlaying = false;
  const np = getNowPlaying();
  if (!np || !np.sequence_name) {
    showNotPlaying = true;
  } else {
    // SQLite CURRENT_TIMESTAMP is UTC. last_updated is stored as 'YYYY-MM-DD HH:MM:SS'
    // (no TZ suffix). Adding 'Z' makes Date.parse treat it as UTC, matching how
    // it was written.
    const lastMs = Date.parse(np.last_updated + 'Z');
    if (!isFinite(lastMs) || (Date.now() - lastMs) > 10_000) {
      showNotPlaying = true;
    }
  }

  res.json({
    pageSnowEnabled: cfg.page_snow_enabled === 1 || cfg.page_effect === 'snow',
    pageEffect: cfg.page_effect || (cfg.page_snow_enabled === 1 ? 'snow' : 'none'),
    pageEffectColor: cfg.page_effect_color || '',
    pageEffectIntensity: cfg.page_effect_intensity || 'medium',
    playerDecoration: cfg.player_decoration || 'none',
    playerDecorationAnimated: cfg.player_decoration_animated !== 0,
    playerCustomColor: cfg.player_custom_color || '',
    // Lite-only: admin can hide the now-playing bar entirely on viewer pages.
    showPlayerBar: cfg.viewer_show_player_bar !== 0,
    showNotPlaying,
  });
});

// Now-playing display data — what the viewer's player bar shows: title,
// artist, cover art, elapsed time. No audio fields.
router.get('/now-playing', (req, res) => {
  const np = getNowPlaying();
  const cfg = getConfig();

  // Visual settings that always apply regardless of playback state — the
  // viewer page polls this endpoint as a single source of truth for both
  // "what's playing right now" and "how should the bar look."
  const visualConfig = {
    pageSnowEnabled: cfg.page_snow_enabled === 1 || cfg.page_effect === 'snow',
    pageEffect: cfg.page_effect || (cfg.page_snow_enabled === 1 ? 'snow' : 'none'),
    pageEffectColor: cfg.page_effect_color || '',
    pageEffectIntensity: cfg.page_effect_intensity || 'medium',
    playerDecoration: cfg.player_decoration || 'none',
    playerDecorationAnimated: cfg.player_decoration_animated !== 0,
    playerCustomColor: cfg.player_custom_color || '',
    showPlayerBar: cfg.viewer_show_player_bar !== 0,
  };

  // OFF-mode rule (v0.4.1+): when viewer control is off, the show is
  // hands-off from ShowPilot's perspective — no votes, no requests, no
  // PSAs, AND no now-playing display. The viewer page should look quiet,
  // not surface a player bar implying ShowPilot is active. We return
  // playing:false so the client's existing hideBar() path runs (no
  // client change needed). Visual config still flows through so themes
  // remain consistent if/when the bar reappears later.
  if (cfg.viewer_control_mode === 'OFF') {
    return res.json({ playing: false, ...visualConfig });
  }

  if (!np || !np.sequence_name) {
    return res.json({ playing: false, ...visualConfig });
  }
  const seq = getSequenceByName(np.sequence_name);
  if (!seq) {
    return res.json({ playing: true, sequenceName: np.sequence_name, ...visualConfig });
  }

  // How long has this song been playing? Used by the bar to show
  // elapsed time / progress (display-only — no audio scheduling).
  const startedAtMs = np.started_at ? new Date(np.started_at.replace(' ', 'T') + 'Z').getTime() : null;
  const elapsedSec = startedAtMs ? Math.max(0, (Date.now() - startedAtMs) / 1000) : 0;

  res.json({
    playing: true,
    sequenceName: np.sequence_name,
    displayName: seq.display_name || np.sequence_name,
    artist: seq.artist || '',
    imageUrl: bustCoverUrl(seq.image_url) || null,
    durationSec: seq.duration_seconds || null,
    elapsedSec: Math.round(elapsedSec * 10) / 10,
    startedAt: np.started_at,
    ...visualConfig,
  });
});

module.exports = router;
router.startRace = startRace;
router.clearRaceTimer = clearRaceTimer;

// What happens when the viewer mode changes (v0.33.231+, moved here from the
// admin route so the scheduler can do exactly the same): tell open pages,
// start a race when switching to Race mode (with timer-based resolution),
// and clear any race when switching away.
function applyModeEffects(io, mode, opts = {}) {
  if (io && opts.announce !== false) io.emit('viewerModeChanged', { mode });
  if (mode === 'RACE') {
    const endsAt = startRace(getConfig());
    if (io) io.emit('raceStarted', { endsAt });
    if (endsAt) {
      const ms = new Date(endsAt).getTime() - Date.now();
      if (ms > 0) {
        _raceTimerHandle = setTimeout(() => {
          _raceTimerHandle = null;
          const latestCfg = getConfig();
          if (latestCfg.race_active && !latestCfg.race_winner) {
            const leader = getRaceLeader();
            if (leader) {
              const seq = db.prepare(`SELECT display_name, artist FROM sequences WHERE name = ? LIMIT 1`).get(leader.sequence_name);
              resolveRace(io, leader.sequence_name, seq?.display_name || leader.sequence_name, seq?.artist || '', leader.count);
            } else {
              db.prepare(`UPDATE config SET race_active = 0 WHERE id = 1`).run();
              if (io) io.emit('raceEnded', { noWinner: true });
            }
          }
        }, Math.max(ms, 0));
      }
    }
  } else {
    clearRaceTimer();
    db.prepare(`UPDATE config SET race_active = 0, race_winner = NULL, race_started_at = NULL, race_ends_at = NULL WHERE id = 1`).run();
  }
}
// Set the viewer mode the same way the admin does (remembering the last
// active mode for "Turn On"), then apply its effects.
function setViewerMode(io, mode, opts = {}) {
  const cfg = getConfig();
  const updates = { viewer_control_mode: mode };
  const { RESTORABLE_MODES } = require('../lib/db');
  if (RESTORABLE_MODES.includes(mode)) updates.last_active_mode = mode;
  else if (RESTORABLE_MODES.includes(cfg.viewer_control_mode)) updates.last_active_mode = cfg.viewer_control_mode;
  updateConfig(updates);
  applyModeEffects(io, mode, opts);
}
router.applyModeEffects = applyModeEffects;
router.setViewerMode = setViewerMode;
router.resolveRace = resolveRace;
Object.defineProperty(router, '_raceTimerHandle', {
  get: () => _raceTimerHandle,
  set: (v) => { _raceTimerHandle = v; },
  configurable: true,
});

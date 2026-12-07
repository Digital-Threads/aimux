# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/) and this project adheres to
[Semantic Versioning](https://semver.org/).

## [0.37.1] - 2026-12-07

### Fixed
- **A profile that was never signed in** (a new `~/.claude` holding only `CLAUDE.md`)
  no longer reads as a token that expired and that the next run will renew. `aimux
  status` shows `no login` and how to sign in (`aimux auth login <name>`); so do the
  band, `/aimux` and the dashboard.
- **A login past its own end** shows `✗ login ended` in the `AUTH` column of `aimux
  status` and is not counted as authenticated; the column said `✓ oauth` while the note
  below said to sign in again. The band says `login ended` for it too.
- **codex sessions in the dashboard's heaviest sessions** are told apart: codex ids
  start with the time, so several sessions of one day showed the same short id. They
  show the end of the id now; the whole id is still on hover.

## [0.37.0] - 2026-12-07

### Added
- **A codex session that runs out carries on under another codex subscription.** An
  interactive `aimux run <codex profile>` (or `… resume <id>`) whose subscription runs
  out offers, as claude sessions do, to continue under the codex subscription with the
  most room: one Enter, and `codex resume <id>` starts there. aimux reads the hit from
  the session's rollout (`rate_limits` of the last call, or a `usage_limit_exceeded`
  error). Where `/proc` shows it (Linux, WSL) it follows the rollout the codex process
  holds open, so another terminal on the same profile is never picked up. It needs a
  second codex profile.
- **An unattended `aimux run <profile> -p "…"` carries on instead of dying.** With
  nobody to ask, a claude `-p` run that runs out of its subscription moves on its own to
  the one with the most room and tells claude to carry on from where it stopped. It runs
  under a session id aimux gives it, so the session is known, and only the last run's
  answer reaches stdout (the one that ran out goes to stderr). `--no-session-persistence`
  keeps the old behaviour.
- **`aimux profile order <profiles…>`**: the order claude subscriptions are spent in. A
  move goes to the first one with room, the next only once it runs out; no names prints
  the order, `--clear` forgets it. The mod follows it too.
- **The mod prices a move and offers cheaper ones.** The offer says how many tokens the
  other subscription has to read into its prompt cache and what that costs at list
  price. From 80% of a window, once this session's cache has gone cold (staying writes
  it all again too), it offers a move that costs nothing more: `/exit`, then a yes when
  aimux asks, moves with no limit hit. With a spend order, it offers to move back, with a desktop notification,
  once a subscription earlier in the order has room again.
- **`aimux mod on` / `aimux mod off`.** `on` loads the aimux band into every Claude
  session, not only the ones `aimux run` starts, by naming it in the shared
  `settings.json` (`CLAUDE_CODE_PLUGIN_DIRS`, through a link at `~/.aimux/mod` that
  follows aimux upgrades). A plain `claude` then shows the profile `aimux use` chose in
  that shell, else the source profile, and a move is a command the band names (`/exit`,
  then `aimux run <profile> --resume <id>`). `aimux doctor` warns when the settings name
  the mod but it is missing.
- **Subagents near a limit.** From 90% of a window the band says once that subagents and
  workflows will use up the rest fast. In `/config`, *Subagents near a limit* (`sonnet`
  or `haiku`) runs new subagents and workflow agents that would run on a bigger model on
  that one.
- **Searches near a limit** (`/config`, off by default). From 90%, a search Claude would
  give an Explore agent runs under the subscription with the most room as a `claude -p`
  there that can only read files (Read, Grep, Glob; no MCP servers; permissions asked as
  a plain session asks them, so a read outside the project is refused; no session is
  kept), and its answer comes back to this session.
- **What the spend came from.** `aimux usage` and the dashboard show Claude's spend by
  effort level, and what each cause of a prompt-cache miss cost over reading the same
  tokens from the cache (nothing cached to build on, earlier messages changed, the
  system prompt or tools changed, the model switched).
- **`aimux auth setup-token <profile>`** runs `claude setup-token` in the profile's own
  config dir and saves the token once Anthropic accepts it, chmod 600; the source
  profile too. An Enter at a `--token` prompt makes one the same way. Where the token
  can't be taken from the screen (no `script`, as on Windows), it is asked for.
- **`aimux usage --web`** opens the chosen profile and period as a report in the browser
  (`--no-open` prints the address). Select a chart column, or step with the arrow keys,
  to see which models, projects and sessions it came from, at what effort, and what its
  cache misses cost.
- **`aimux status --watch`** shows, under the table, where each 5-hour and weekly window
  is heading at the current pace, from the same readings as the table.
- **`aimux split` panes** name the subscription their session runs on now, and relabel
  when it moves on. With the mod on they also say what the session is doing:
  `working`, `your turn`, `needs your OK`. Only panes `aimux split` opened are labelled;
  other tmux panes are left alone.
- **`aimux doctor`** names the folders in `~/.aimux/profiles` no profile uses (some still
  hold an old login), each with the command that removes it.
- The dashboard marks setup-token profiles, says how to replace a token that was turned
  away, and says when a browser login ends.

### Changed
- **codex usage** is read from the record codex 0.174 writes of each call: the model that
  answered it (a turn can switch models), cache writes apart, and no call lost or counted
  twice when codex repeats a running total.
- The first `aimux usage` or dashboard after the upgrade reads the transcripts once more,
  to pick up the effort and cache-miss figures and the hour-long cache writes.
- A `-p` run no longer changes the profile `aimux run` offers first in that folder, and
  the `Auto-sync:` line goes to stderr, so it never mixes into a `-p` run's answer.

### Fixed
- **The weekly forecast ran ahead of itself.** It counted the working hours left as if a
  new working day began at each reading, so a reading taken in the evening counted the
  night as work: 14% sixteen hours into a week read 108% by the reset instead of 98%. The
  hours gone and the hours left, and the time a window runs out, are now counted from the
  window's start. The dashboard's verdicts move with it.
- **Cache writes kept for an hour were priced as five-minute ones.** Claude Code writes
  its prompt cache for an hour, which Anthropic bills at twice the input price, not 1.25
  times; dollar estimates in `aimux usage` and the dashboard now use that.
- `aimux init` with several `~/.claude*` dirs holding only real files (no links) listed
  them all as sources, kept the first, and made no profile of the rest, so `aimux run
  work` failed. `~/.claude` is the source now (else the fullest dir), and the others
  become profiles.
- The README installed the unscoped `aimux` package, which does not exist on npm; it is
  `@digital-threads/aimux`. It also said codex profiles keep `sessions/` private: they
  share it, and the resume index, with `~/.codex`.

## [0.36.1] - 2026-12-05

### Changed
- **The source profile takes a setup-token too.** `aimux profile update main --token`
  refused it as "your own ~/.claude login". It now keeps the token in `~/.claude/.env`,
  which is private and reaches no other profile: `aimux run main` and `aimux use main`
  start on it, and a plain `claude` outside aimux keeps its own login.

### Fixed
- `--token sk-ant-oat…` failed with "too many arguments" and left the token in the shell
  history. It now says plainly that `--token` takes no value (paste it when asked, or
  pipe it in), and the message never repeats the token.
- Handing off a codex session codex had packed (`rollout-*.jsonl.zst`) found no transcript
  to summarize and fell back to the session's first prompt. The end of a packed session
  is now read by stream, as much as a handoff takes (60,000 characters); for a 163 MB
  packed file that took 5 seconds. `aimux logs` reads it the same way.

## [0.36.0] - 2026-12-05

### Added
- **Profiles that log in with `claude setup-token`.** `aimux profile add <name> --token`
  asks for the token with no echo (or reads it from a pipe) and saves it to the
  profile's `.env` as `CLAUDE_CODE_OAUTH_TOKEN`, chmod 600, so `aimux run` and
  `aimux use` start claude on that account without a browser login, and switching
  between several such profiles swaps the token. `aimux profile update <name> --token`
  replaces one. A pasted API key, a token cut by a line break, or `--token` with
  `--api`, `--provider`, another CLI or the source profile is refused, and no message
  repeats the token. The token can come from a file too:
  `aimux profile add <name> --token < token.env`.
  - `aimux status` counts such a profile as logged in (`✓ token`) and shows its 5h/7d
    usage, so `aimux run --auto` and `aimux split` take it in. A setup-token can run
    models and nothing else (the usage endpoint wants the `user:profile` scope it
    lacks), so its windows come from the headers of one 1-token request, and nothing
    is renewed. A token turned away says to replace it, not to run the CLI.
  - `aimux auth login` refuses a token profile, since claude would keep using the token
    over the browser login it saved.
  - A `CLAUDE_CODE_OAUTH_TOKEN` the shell carries on its own (from an rc file) no longer
    reaches any profile but the source: claude took it over the profile's stored login
    without asking, so `aimux run work` ran on that token's account. `aimux run` leaves
    it out, and `aimux use` unsets it in the shell and says so, so a plain `claude`
    after the switch logs in as the profile. A profile with a token of its own still
    runs on that one. The source profile keeps the shell's token, with a warning.

### Changed
- **The mod's notices replace each other.** Its warnings (90% of a window, a spent one,
  the offer to move, a model's own week) are one line on the bar by the prompt, each
  kind under its own key, so a newer one replaces the last instead of piling up as
  boxes. The mod now states Claude Code 2.1.333 or newer, which that needs; an older
  Claude Code leaves the mod off rather than half-working. It has a version (1.0.0).
- **codex `queue` and `delete`** get the aimux overlay (`-p aimux`) as `exec` does, since
  codex 0.16x takes it there; `agents` and `cloud` do not take it and stay without.

### Fixed
- **Packed codex sessions.** codex 0.156+ packs old sessions into
  `rollout-*.jsonl.zst`; on the maintainer's machine 660 of 692. aimux read only plain
  rollouts, so usage, cost, the session list and search lost most of codex's history
  (30 days of one profile: 2,326 requests counted instead of 10,431). A packed session
  is listed from its start and read once, by stream, for usage, kept like a plain one:
  `aimux usage` says when it does so, and the first time can take minutes (146 sessions,
  about 80 seconds). It needs Node 22.15 or newer; on an older one packed sessions are
  skipped as before.
- **Claude's newer files beside the private ones.** Claude Code 2.1.32x writes
  `policy-limits.json.signature.json`, `policy-limits.json.stamp.json`,
  `remote-settings.json.synced-at` and the like next to the private files, and
  `remote-settings-consent.json`. Matched by exact name they counted as shared, so
  `aimux doctor` reported conflicts and a new profile would have got the source
  account's copies. A private file's companions are now private too.
- **Prices.** Fable 5.2, now Claude Code's default Fable, costs $8/$40 and reads its
  cache at $0.20 (it was priced as Fable 5, $10/$50/$1); a newer Fable falls back to it.
  gpt-6.2-astra ($8/$40), gpt-6.2-sol (codex's default, $2/$10) and gpt-6.1-terra
  ($1/$5) have rows of their own instead of all priced as gpt-6.1-sol, and gpt-5.6-sol
  is $5/$30.
- The agents view (respawn, stop, `--bg`, resume) starts a profile's claude with the
  profile's `.env`, as `aimux run` does. An API profile resumed from there started with
  no key.

## [0.35.1] - 2026-11-06

### Fixed
- An agy profile's own login holds only where `agy` keeps the login in a file, as it does
  with no system keychain (WSL, a headless Linux). On Windows, macOS and a Linux desktop
  it keeps it in the keychain (Credential Manager, Keychain, Secret Service), one for the
  whole user, which a stand-in home can't keep apart: every agy profile then shares your
  usual login, and signing in or out in one does it for all. 0.35.0 promised separate
  logins everywhere. `aimux auth login` now says when the login went to the keychain,
  and the README says where separation holds. Settings and conversations stay private
  either way.

## [0.35.0] - 2026-11-06

### Added
- **Antigravity CLI support (`--cli agy`).** Google replaced Gemini CLI with `agy` for
  personal accounts, so `aimux profile add ag --cli agy` now makes an Antigravity
  profile: its own login, settings and conversations, with `aimux auth login`,
  `aimux run` and the model flag working as for the other CLIs (#27).
  - `agy` reads its config only from `~/.gemini/antigravity-cli` and has no variable to
    move it, so an agy profile runs with a stand-in home (`HOME`, or `USERPROFILE` on
    Windows): the profile's own dir. Every sync links the rest of the real home into it,
    so the tools the agent runs keep `.gitconfig`, `.ssh` and the gh login, and skills,
    plugins and MCP servers in `~/.gemini/config` are shared by every profile.
  - `~/.gemini/config` is made in the real home if it isn't there yet, so agy can't
    keep a private copy per profile. Your own links in the stand-in stay; a real file
    where a link belongs (`sed -i` swaps a link for one) is reported as a conflict.
  - aimux started by the agent works from the real home, which it gets in
    `AIMUX_REAL_HOME`, so other profiles' links never go through the stand-in.
  - `aimux use` refuses an agy profile: exported into a shell, the stand-in would move
    the shell's own home, and the next switch would unset `HOME`.
  - `aimux profile remove` deletes the whole stand-in, so a profile made later under
    that name doesn't inherit its links.
  - Windows is not verified yet: there agy should read its home from `USERPROFILE`.
- **`aimux memory`.** Claude's auto-memory lives in `~/.claude/projects/<project>/memory`,
  shared by every profile, outside the repo and with no history. `aimux memory` lists
  the current folder's notes and flags notes saved twice, notes `MEMORY.md` doesn't
  list (no session loads those) and index lines pointing at nothing; `--all` lists
  every project; `aimux memory export [dir]` copies the notes into the repo (default
  `.claude/memory`) and never overwrites a file that differs there. It refuses a folder
  outside the repo and never writes through a link, which a cloned repo could plant
  where a note goes.
- **Fable's weekly limit.** The usage endpoint now also reports weekly limits that count
  one model only. Once used, Fable's shows in `aimux status`, `status --json`, the
  dashboard and the band and `/aimux` in Claude Code, which warns at 90% as for the
  plan's own windows. It doesn't judge the plan: a spent Fable week leaves every other
  model running.
- **Background spend in `aimux usage`.** Subagents and plugins' own claude runs write
  transcripts of their own, and aimux used to set them aside as not conversations — yet
  they spend the same subscription: on the maintainer's machine, more than half of one
  profile's week. They now count in their profile, attributed by the session that
  started them, and show on a line of their own (`└ background`) under it, in
  `usage --json` (`profiles[].background`) and on the dashboard. There are tens of
  thousands of such files, so each one's spend is kept summed with the scan's notes
  rather than in an index file of its own: the first scan reads them once, later ones
  only those that grew.
- **Anthropic's status.** aimux reads status.claude.com with the limits; while it reports
  trouble, `aimux status`, `status --json` (`service`), the dashboard and the band and
  `/aimux` in Claude Code say so, since no subscription switch fixes that.
- **When a login ends.** Since Claude Code 2.1.318 a claude.ai login has a hard end that
  renewing can't move. aimux reads it from the stored login and says so a week ahead;
  past it, it no longer asks claude to renew and says to run `aimux auth login`.

### Fixed
- Claude Haiku 5.5 was priced as Haiku 4.5, ten times too high: it costs $0.10/$0.50 per
  million tokens, and $0.50/$2.50 for a request whose prompt is over 100K, which aimux
  now prices request by request. Sonnet 5.5 reads its cache at $0.10, not $0.20.
- On macOS a leftover `~/.claude/.credentials.json` hid the fresher login in the
  Keychain, so a profile claude had renewed read as "login expired". aimux now takes
  whichever of the two expires later.
- aimux renews a lapsed login only on Claude Code 2.1.317 or newer: an older
  `claude auth status` could quit mid-refresh and sign the profile out. `aimux doctor`
  warns about an older claude.
- Counting usage no longer reads the request records Claude Code 2.1.300 started
  keeping in transcripts, some of them many megabytes, in search of a usage figure
  they never hold.

## [0.34.1] - 2026-10-17

### Changed
- Claude limits are read the way claude's own `/usage` reads them: a plain request that
  runs no model, so checking costs no quota. Until now every reading sent each
  subscription a one-token request to Haiku. When that endpoint does not answer with
  figures, aimux falls back to the old request.

### Fixed
- A subscription left unopened for more than about eight hours no longer reads as
  "login expired" while claude itself signs in without a word. Claude's access token
  lives about that long and only claude renews it, on its next start; aimux now asks
  claude to renew it (`claude auth status`, no model run) and reads the limits again.
  "Login expired" is left for a login claude itself cannot renew.

## [0.34.0] - 2026-10-13

### Added
- **`aimux dashboard`** opens a page in the browser with every subscription in one
  place. On top, the limits right now: each 5-hour and weekly window, when it resets,
  and a verdict on the pace — on pace, tight (on course for 85% or more), over pace
  (runs out before the reset, with the time) or spent — plus who has the most room, who
  is closest to a limit and what resets next. The weekly forecast counts twelve working
  hours to a day, so one busy day does not read as running out. Below, where the tokens went over 24 hours, 7 days, 30 days
  or all time: by day and subscription, per subscription with cache reads in a column
  of their own, by model, by project, and the heaviest sessions. aimux serves the page
  itself on `http://localhost:4747`, to this machine only, and the figures only to a page
  opened through the address it prints; `--port`, `--no-open`. The page is in English
  and Russian, light and dark, and carries its own typefaces (Geist and Geist Mono, under
  the SIL Open Font License), so it looks the same everywhere and asks the network for
  nothing.
- **`aimux mcp`**, a read-only MCP server over stdio with the same figures for an AI
  client: `aimux_limits`, `aimux_usage`, `aimux_limits_history`. Add it with
  `claude mcp add aimux -- aimux mcp`.
- **`aimux usage --json`** prints the full report: per profile, day, model, project and
  the heaviest sessions.
- The readings of the limits taken by the dashboard, by the band in Claude Code and by
  `aimux status --json` are kept in `~/.aimux/limits-history.jsonl` (a megabyte at most),
  so the dashboard can draw how a window has been filling.

### Fixed
- **`aimux usage` left out the heaviest sessions.** A claude transcript over about
  512 MB is more than Node loads as one string, and the read failed without a word: the
  sessions that cost the most were missing from every total. Transcripts are now read
  in pieces.
- **codex usage was counted wrong in three ways.** Rollouts over 256 MB were skipped. A
  session's last running total was taken as what it spent, but codex starts that total
  over each time the session is resumed, so a resumed session was undercounted — up to
  twelve times on real data. And the whole of a session landed on the day it was last
  written, so one that ran for months showed up as a day's spend. Each model call is now
  counted on its own, at its own time. A forked session's rollout opens with a copy of
  its parent's calls; those are counted once, with the parent.
- **codex usage is credited to a profile.** It all went to `unknown`. A turn is now
  credited to the profile it was typed under, read from codex's own prompt history,
  which each profile keeps to itself; a subagent's calls go with the thread that started
  it. Turns typed into plain `codex` and `codex exec` runs have no profile and stay
  `unknown`.

### Changed
- **`aimux usage` is fast after the first run.** What it finds is kept under
  `~/.aimux/usage-index`, and a later run reads only what was added since: about a
  second instead of the better part of a minute on a machine with tens of thousands of
  transcripts. The first run after this update reads everything once. The index takes
  roughly 250 bytes per request counted and is readable by you alone; it is a cache, can
  be deleted, and `aimux usage --all` clears what belongs to transcripts that are gone.
- For codex the REQ column counts model calls, as it does for claude, not sessions.

## [0.33.0] - 2026-10-04

### Added
- **`/aimux` inside Claude Code** prints every subscription on its own line, each window
  with the time until it resets, read fresh. It is a local command: no model request.
- **`aimux status --watch [seconds]`** keeps the table on screen and reads the limits
  again every N seconds (default 60, at least 15 — each reading is a request per
  subscription), with the time of the last reading under the table.
- The band above the prompt says when a window resets once it passes 80%:
  `5h:92% (resets in 40m)`.

### Changed
- **A spent subscription is recognised by a second sign.** The offer to move (`/exit`
  placed in the prompt) used to wait for Claude Code to report a window at 100%. It now
  also comes when a turn is refused over a rate limit while a window is at 95% or more
  — a refusal with room left in every window is the API being busy, and moves nothing.
  And if you pressed Enter on the offer but the transcript records no spent window,
  aimux no longer just exits: it says so and prints the command to carry on elsewhere.
- **codex no longer warns "--profile requires embedded mode" at every start.** aimux
  layers the shared settings with `-p`, with which codex cannot use its shared
  background server; on codex 0.156 and newer aimux now asks for that mode outright
  (`--no-daemon`) for the interactive TUI, `resume` and `fork`. Nothing is lost: that
  server is one per CODEX_HOME, copies the whole CLI into each profile to start, and
  only backs `codex agents` and remote control.

### Internal
- The run → limit → ask → move loop moved out of the CLI entry point into the core
  (`runWithContinuation`) and is covered by tests: no hit, asking and resuming with the
  user's flags, a refusal, a move already agreed inside claude, no subscription with
  room, and a chain of moves.

## [0.32.4] - 2026-10-04

### Fixed
- A subscription could show `–` for up to five minutes after one failed check — a busy
  API or a dropped connection at the moment its limits were read. A check that fails
  fast for any reason but a stale login is now made once more right away.

## [0.32.3] - 2026-10-04

### Changed
- **The subscriptions' usage is drawn in a band of its own above the prompt.** Claude
  Code draws a mod's status line as one of its pinned warnings — yellow, with a `⚠` in
  front — so the usage looked like something was wrong. The band has plain colors:
  labels dim, this session's subscription bold, each percentage green, yellow from 60%
  and red from 80%, as in `aimux status`. On a narrow terminal it wraps as a line.

### Fixed
- Codex limits still went missing now and then: Cloudflare refuses the first requests
  on a new connection, sometimes several in a row. aimux now tries up to five times, a
  beat apart (a refusal costs about 30 ms).

## [0.32.2] - 2026-10-04

### Fixed
- After logging in again, the Claude Code status line kept saying `login expired` for
  that subscription for up to nine minutes — even in a session running on it. The
  shared reading under `~/.aimux` is now taken again as soon as any subscription's login
  changes, and the session's own subscription is never marked as needing a login:
  the session running is proof enough.
- The status line leads with the session's own subscription, `▸ omni (this session)`,
  then the rest after `│` — a `▸` somewhere along the list was easy to miss.
- Codex limits came and went: about one check in three showed `–` (in `aimux status`
  and on the status line). Cloudflare, in front of the ChatGPT usage endpoint, turns
  away a request every so often with an instant 403 while the next one goes through;
  aimux now asks up to three times before calling the figures unavailable.

## [0.32.1] - 2026-10-04

### Changed
- The Claude Code status line names each window: `▸main 5h:10% 7d:4% · dt 5h:7% 7d:41%`
  instead of `▸main 10/4 · dt 7/41`, which did not say what the numbers were. It now
  reads like claude's own status line; a window a subscription does not have (codex's
  5-hour one) is left out, and a stale login says `login expired`.

## [0.32.0] - 2026-10-04

### Added
- **Every subscription's usage inside Claude Code.** A claude session started with
  `aimux run` (or in an `aimux split` pane) shows every subscription's 5-hour and weekly
  usage on its status line, the one it runs on marked, and warns when that one passes
  90% of a window — when it resets, and which subscription has more room left — instead
  of leaving you to find out when the limit stops the session.
- **Moving to another subscription is one Enter.** Once the window is spent, the mod
  puts `/exit` in the prompt (never over a draft) and says where the conversation goes;
  pressing Enter on it tells aimux you already agreed, so it carries the session over
  without the `Continue … [Y/n]` question. Leaving any other way (Ctrl-C, Ctrl-D) still
  asks. Both pieces are a Claude Code mod
  (2.1.287 or newer) shipped in the package and loaded with `--plugin-dir` into the
  interactive sessions aimux starts, nowhere else. The session's own figures come with
  every reply; the others are refreshed at most every five minutes and only after a
  turn, so an idle session sends nothing. `AIMUX_NO_MOD=1` turns it off.
- **`aimux status --json`** prints every subscription's windows for scripts, and
  `--max-age <seconds>` reuses a reading that recent: the reading is kept under
  `~/.aimux`, so a dozen open sessions share one probe instead of each sending its own.

## [0.31.0] - 2026-09-30

### Changed
- **Closing the `aimux split` window ends its panes, as in any terminal.** The tmux
  session it opened used to live on in the background after the window closed, with
  every claude in it still running. It now ends with its window, and so does detaching
  from it (`Ctrl-b d`). The conversations are saved as always — `aimux run <profile>
  --resume` picks one up again. A split opened from inside your own tmux is unchanged:
  that window is yours to manage.

## [0.30.0] - 2026-09-30

### Changed
- **`aimux status` fits a normal terminal.** Columns were fixed widths that added up to
  about 130 characters, so on an 80-column terminal Ink wrapped every row in half. Each
  column is now as wide as its widest cell, measured in terminal cells so wide-glyph
  names line up. A typical table, reset times included, fits in 80 columns; when one
  does not, the reset times go first, then the auto-mode rules, and anything still too
  wide is cut short with `…` — rows never wrap, and usage percentages are never cut.
- The AUTOMODE column only appears when some profile has auto-mode rules. The rules live
  in the shared `settings.json`, so without any every row read the same `✓0 ✗0`.
- **`aimux --help` is grouped** into Everyday, Setup and Maintenance commands instead of
  one flat list of eighteen.
- **"Profile not found" names the profiles that exist** — in `run`, `use`, `profile`
  and every other command that takes a profile name — or says to run `aimux init` when
  there are none.

### Fixed
- `aimux usage` counted the notices Claude Code writes into a transcript itself — a spent
  limit, an API error — as requests, and listed their pseudo-model `<synthetic>` next to
  the real ones. They are no longer counted: no request was made.

## [0.29.0] - 2026-09-30

### Fixed
- **`aimux run main` could log in as a different profile.** Launching a profile copied
  this process's whole environment, and the source profile sets no config-dir variable
  of its own — so it inherited whatever the shell held. After `aimux use dt`, or with
  aimux running inside a session it launched, `aimux run main` started claude with dt's
  config dir and dt's account (verified on two real accounts). Every variable a shell
  switch exported leaked the same way into any other profile's run: an API profile's
  `ANTHROPIC_BASE_URL` and token, and since 0.28.0 its `ANTHROPIC_MODEL`. Every launch
  path — run, headless, auth login, live sessions, the agents view and the status
  auth probe — now starts from the environment minus what belongs to another profile.
  A source relocated with `CLAUDE_CONFIG_DIR` keeps working: a config dir that already
  points at the profile's own dir is left alone.
- `aimux run --auto --continue` failed with "Profile '--continue' not found": with no
  profile named, the first passthrough flag was taken as the profile.
- **codex's nested `sqlite/state_<N>.sqlite` link heals like the top-level one** (added in
  0.27.0). A real DB codex created in the profile before the source had one used to be
  reported as a conflict on every sync — leaving `resume` with only that profile's threads
  — and it is now replaced by the link; a link left behind when codex moves on to a newer
  state DB is pruned. A DB that codex may still have open (its `-wal` / `-shm` files are
  present) is never replaced — it stays a conflict until codex closes it.

### Added
- **`aimux split [profiles...]` — several subscriptions side by side in one terminal.**
  One tmux pane per profile (default: every logged-in claude subscription — API-key
  profiles are left out, since they bill per token), each running a full
  `aimux run <profile>` and labelled with its profile on the pane border. Inside tmux it
  opens a new window rather than nesting. The label is a pane option, not the pane
  title, because claude rewrites the terminal title the moment it starts. A pane whose
  run fails stays open with its error until Enter, instead of vanishing with it; if tmux
  itself fails half way, the half-built session or window is removed.
- **A session whose subscription runs out can continue on another one.** When an
  interactive `aimux run` session stops on an exhausted window, aimux offers to resume
  the same session on the subscription with the most room (Enter = yes; Ctrl-D = no).
  The flags it was started with — permissions, extra dirs, MCP config — come along; the
  opening prompt is not sent again. Detection is local: Claude Code writes the hit into
  the transcript as a `rate_limit` record whose `quotaLimits.status` is `rejected`,
  naming the window and its reset — so an ordinary exit costs no network, a transient
  server 429 (no `quotaLimits`) never triggers it, and neither does a window that reset
  while the session sat idle or a hit left over from an earlier run. aimux follows the
  session claude itself records for the running process (`sessions/<pid>.json`), so it
  continues the conversation the process actually ended on — after `/clear`, `/resume`
  or `--fork-session` too — and never one another terminal runs under the same profile.
  The prompt is read by a separate `sh`, so aimux never holds the terminal's input and
  the next claude gets every keystroke. Only a real hit probes the other profiles to
  rank them. Checked against this machine's
  transcripts: of 204 with a rate-limit record, 175 end on an exhausted subscription.

### Changed
- **`aimux usage` attributes sessions aimux did not launch.** Claude Code creates
  `session-env/<session id>` in the config dir each session runs under, and since
  0.27.0 every profile has its own. aimux now uses that marker when it has no launch
  record — `aimux use` + plain `claude`, background agents and the like. It is applied
  per turn, from the moment the profile opened the session, so a session begun under one
  subscription and resumed under another is split between them rather than credited
  whole to the last — it takes precedence over `.claude.json`'s `lastSessionId`, which
  names only a profile's latest session, and names it whole. Markers from before a profile had its own `session-env` are ignored:
  they may belong to any profile. Over the last five days on a real install, spend
  attributed to no profile fell from $642 to $215.

## [0.28.0] - 2026-09-30

### Fixed
- **`aimux usage` overstated cost several times over.** Any model missing from the
  price table fell back to the Opus 4.1 rate of $15/$75 per million tokens, and so did
  Opus 4.6–4.8, which have cost $5/$25 since Opus 4.5. Opus 5.5 ($4/$20) was priced
  almost 4× too high, Sonnet 5 and 5.5 ($2/$10) 1.5× too high, and codex's GPT-6 models
  had no price at all and counted as $0. Prices are now taken from the providers' own
  pages (checked 2026-09-30) for Opus 4.5–5.5, Sonnet 4–5.5, Fable 5 and 5.1, Haiku 4.5,
  GPT-6.1 Sol / 6 Sol / Luna / Astra, GPT-5.6, and DeepSeek Flash and V4 Pro. Cache
  reads are now priced per model — Opus 5.5 reads its cache at 0.05× input, not the
  0.1× the table used to assume. On a real week of Opus 5 / 5.5 use the estimate fell
  from $8,719 to $2,333.
  - DeepSeek is priced at its off-peak rate; peak doubles it, but only on weekday
    mornings UTC, about a fifth of the week.
- **`aimux use` now carries the profile's model.** `aimux run` passes it as `--model`,
  but a shell switch has no command line, so a plain `claude` afterwards ran on
  claude's own default: `aimux run pl` and `aimux use pl` + `claude` could start
  different models. The model is exported as `ANTHROPIC_MODEL`, taking precedence over
  one in the profile's `.env` the same way `--model` does, and is cleared on the next
  switch like every other managed variable. codex reads its model from flags and its
  own config only, so codex profiles are unchanged.
- **API-profile defaults and the DeepSeek preset named retired models.** Blank model
  prompts in `aimux profile add --api` defaulted to `claude-opus-4-6` /
  `claude-sonnet-4-6`; they now default to `claude-opus-5-5` / `claude-sonnet-5-5`.
  The DeepSeek preset used `deepseek-chat` / `deepseek-reasoner`, which DeepSeek no
  longer lists; it now uses `deepseek-flash` and `deepseek-v4-pro`.
- A codex scanner test asserted a date window relative to the real clock and expired
  on its own 100 days after it was written; it now pins the file time to the test clock.

### Added
- **`aimux profile update <name> --unset-model`** removes a profile's pinned model so the
  CLI picks its own default. Previously the only way was editing `config.yaml` by hand.

### Changed
- The README now recommends a family alias such as `opus[1m]` for a profile's model.
  A full id like `claude-opus-5` pins that version: when Opus 5.5 became Claude Code's
  default, profiles pinned to Opus 5 stayed on it, which read as "the new model does
  not switch on".

## [0.27.0] - 2026-09-24

### Fixed
- **Claude Code's newer runtime directories are no longer shared between profiles.**
  The private list predated them, so `state/`, `session-env/`, `backups/`, `remote/`,
  `security/`, `shell-snapshots/` and `cache/` were symlinked into every profile: two
  subscriptions writing one copy of per-session and per-install state, and — worst of
  the set — `backups/`, which holds copies of the private `.claude.json` with its
  account on it. On a real install this was over a gigabyte of shared runtime and a
  standing `doctor` conflict on `state/`. Existing profiles self-heal on the next
  `aimux rebuild`; `projects/` stays shared, since resuming one session under another
  subscription depends on it.

### Added
- **codex's session-state DB is now followed into `$CODEX_HOME/sqlite/`.** codex 0.15x
  is relocating its databases there one at a time — logs and queues have already moved,
  the resume index has not. aimux links `state_<N>.sqlite` in both places, so the move
  lands without `codex resume` silently going empty under a profile the way it did
  before 0.21.1. Only the state DB is linked: the neighbouring logs, queue and goals
  DBs are per-profile.
  - An adapter link may now sit in a subdirectory; sync creates the parent directory
    in the profile.

## [0.26.2] - 2026-09-13

### Fixed
- **On macOS the limits column showed no figures, and the source profile was
  misreported as `login?`.** Claude Code keeps OAuth credentials in the login
  Keychain there, not in `<profile>/.credentials.json`, and aimux only looked for
  the file. It now falls back to the Keychain both when deciding whether to probe a
  profile and when reading its token; without the first half a logged-in profile
  was dropped before its token was ever read. The service name follows claude's own
  rule — bare for the source profile, otherwise suffixed with the first 8 hex of the
  sha256 of the NFC-normalized config dir. Lookups run only on macOS and are
  time-limited, so a locked Keychain cannot hang the table. This also makes
  `aimux run --auto` work on macOS, where it previously always fell back.
  Contributed by @noahpollocktech in #25.

## [0.26.1] - 2026-09-13

### Note
- Published from a commit that predates #25, so it does **not** contain the macOS
  Keychain fix an earlier revision of this changelog attributed to it. It is otherwise
  0.26.0 — the first release on npm to ship `aimux run --auto`. Use 0.26.2.

## [0.26.0] - 2026-08-07

### Added
- **`aimux run --auto` picks the subscription with the most room left.** It probes
  every profile's live windows and launches the one whose *tightest* window has the
  most headroom — 10% of the 5h window is worthless when the weekly one sits at 95%,
  so the session would die halfway through either way. Windows a plan does not
  report are ignored rather than counted as free, and a spent window (100%) takes
  that profile out of the running.
  - The swap stays within one CLI: answering "which subscription has room" by
    launching a different tool than the directory asked for would be a surprise, not
    a convenience.
  - With no profile named, `--auto` skips the interactive picker — asking the user
    to choose and then overriding the choice is absurd; the base profile only
    settles which CLI to stay within.
  - Offline, every token stale, or everything exhausted: it says so and launches the
    profile you would have got anyway.

### Changed
- npm keywords and description rewritten around what people actually search for
  (`claude-code`, `codex`, `gemini`, `multi-account`, `rate-limit`). The package was
  absent from the first page of npm results for its own category.

## [0.25.0] - 2026-08-07

### Added
- **A `RESETS` column showing when each window frees up** — a clock time for a
  reset within the next day (what a 5h window always is) and a calendar date
  beyond that, where a bare time would not say which day. Knowing a profile is at
  90% matters much less than knowing whether it clears in twenty minutes or on
  Thursday. A window the plan does not have shows `—` rather than an invented time.
  - The column appears only on terminals at least 120 columns wide. It is the
    widest and least urgent column, and on a narrow terminal Ink would wrap every
    row in half to fit it — the usage percentages always stay.

## [0.24.0] - 2026-08-07

### Added
- **Codex profiles now report their limits too.** The `USED 5H/7D` column was
  claude-only in 0.23.0 and left every codex profile as an em-dash. Codex windows
  come from `GET /backend-api/codex/usage` — the same endpoint the codex CLI reads,
  a plain GET that runs no model and therefore costs no quota. Windows are matched
  on their length, not on the slot they arrive in: on a plan with no 5h window the
  weekly one is delivered as `primary_window`, so trusting the order would have
  labelled a weekly figure as 5h.
  - Limits are read per profile from its own `auth.json` and sent with that
    profile's `chatgpt-account-id`, so numbers can never leak across codex profiles
    even though aimux deliberately shares `sessions/` between them.

### Changed
- **A window the provider does not report now renders as `—`, not `0%`.** Some
  plans have no 5h window at all; claiming 0% used implied a full allowance that
  may not exist.
- **A rejected token is called out as `login?` instead of a silent em-dash**, with
  a line under the table naming the affected profiles. This is the one failure the
  user can act on — a claude token expires roughly hourly and is refreshed by the
  CLI on its next run, so `aimux status` showing `—` for an otherwise healthy
  profile was pure confusion. Network failures stay a quiet em-dash.
  - Only HTTP 401 counts as a login problem. 403 does not: the codex endpoint sits
    behind Cloudflare, which answers a request without a `user-agent` header with a
    403 page even when the token is perfectly valid (aimux now sends one).

## [0.23.0] - 2026-08-07

### Added
- **`aimux status` / `aimux profile list` now show the live 5h and 7d subscription
  windows** in a `USED 5H/7D` column, so you can see which subscription still has
  headroom without opening the agents TUI. The numbers are utilization percentages
  (what has been consumed), colored green / yellow / red at 60% and 80% — the same
  scale the agents view already used.
  - Only claude subscription profiles are probed: the probe is a one-token request
    to the Anthropic API, so a codex or gemini profile would just spend a request for
    headers it cannot return, and 3rd-party API profiles have no 5h/7d windows at all.
    Everything else renders as an em-dash.
  - `--no-limits` skips the probe entirely and hides the column — use it offline, in
    scripts, or when you want the table instantly. A failed or timed-out probe never
    blocks the table; it degrades to an em-dash.

## [0.22.1] - 2026-07-22

### Fixed
- **A new claude profile asked for login again right after `aimux auth login` succeeded.**
  The credentials were never the problem — a freshly created profile dir has no
  `.claude.json`, so `hasCompletedOnboarding` is unset and claude opens its first-run
  wizard on the next `aimux run`. The wizard includes an account step, which reads as
  "my login was lost". `aimux profile add` now seeds the onboarding flag for every claude
  profile, not just `--api` ones (the seed already existed but was wired only to the API
  path). Existing profiles self-heal: `aimux auth login` seeds it after a successful
  login, and `aimux run` seeds it for a profile that already has credentials — gated on
  credentials being present, so an unauthenticated profile still gets its real login
  prompt. An existing `.claude.json` is never overwritten.
  - `seedApiClaudeJson` is renamed to `seedClaudeOnboarding`; the old name stays exported
    as a deprecated alias for `./core` consumers.

## [0.22.0] - 2026-07-22

### Added
- **Self-healing symlinks.** `sync` / `aimux rebuild` now prunes a profile's stale links:
  a symlink pointing at a source entry that no longer exists (dangling), or at an entry
  that has since become private. Previously these accumulated silently and `aimux doctor`
  could only report them — you had to delete them by hand. Adapter-managed links (codex's
  `aimux.config.toml` overlay and `plugins`) are exempt, since they are created by
  `extraLinks` rather than the shared-entry loop.
- **Project → profile bindings.** An optional `bindings` list in `config.yaml` maps a
  directory pattern to a profile, so entering a project auto-selects the right
  subscription. Patterns support `*` and `**`; use `~/work/**` to include subdirectories
  (a bare `~/work` matches that directory only). Relative patterns are anchored to `$HOME`,
  never to the current directory, so a binding means the same thing wherever `aimux` runs.
  Inside a bound directory a bare `aimux use` switches straight to the bound profile;
  `aimux use --pick` forces the interactive picker.
- **`aimux prompt-indicator`** (alias `aimux prompt`) — prints the active profile for a
  shell prompt or Starship. `--format '[aimux: %s]'` wraps it; every `%s` is substituted
  and the profile name is inserted literally.
- **`aimux logs [session]`** — view or grep a session transcript (`--last`, `-g <query>`),
  for both claude and codex formats. Colors are emitted only to a TTY, so piping to a file
  or `grep` produces clean text (also respects `NO_COLOR`).

### Fixed
- **`aimux doctor` no longer reports a healthy codex profile as broken.** codex's
  `plugins` link is adapter-managed and deliberately outside the share allowlist; the
  health sweep counted it as an obsolete symlink while the extraLinks check counted it as
  valid, so the same entry appeared in both `conflicts` and `valid`, and every
  `aimux run <codex-profile>` printed a spurious `repaired plugins`.

## [0.21.1] - 2026-06-29

### Fixed
- **`aimux run <codex-profile> resume` now shows the same sessions as plain `codex
  resume`.** codex 0.14x moved its resume-picker index out of `session_index.jsonl`
  into a schema-versioned SQLite DB (`state_<N>.sqlite`, the `threads` table), which
  aimux didn't share — so a codex profile's picker showed a stale/near-empty list
  while plain `codex` in the same dir (reading the source DB) showed everything. The
  session-index DB is now shared like `sessions/`: a profile symlinks it to the source
  of truth (`~/.codex/state_<N>.sqlite`), so every codex profile sees the full thread
  list. The `-wal`/`-shm` sidecars are intentionally not shared — SQLite recreates them
  next to the symlink's resolved (source) path and checkpoints them on close, so
  concurrent profiles are as safe as two plain `codex` against one home.
  - Existing profiles are migrated automatically: a profile's stale real
    `state_<N>.sqlite` is reclaimed (replaced by the source symlink) on the next sync /
    `aimux rebuild`, since the source DB is authoritative codex-managed state (its
    `threads` are backfilled from the already-shared `sessions/` rollouts), never user
    data. A new optional `CliAdapter.reclaimsFromSource` gates this; claude/gemini keep
    the safe skip-on-conflict default.

## [0.21.0] - 2026-06-29

### Added
- **Gemini CLI support (`--cli gemini`).** A third AI CLI alongside claude and codex.
  `aimux profile add gem --cli gemini` creates an isolated Gemini profile that shares
  knowledge (`GEMINI.md`, `skills`, `commands`, `extensions`, `memories`) from
  `~/.gemini` while keeping auth, `settings.json`, and history private. `run` / `use`
  launch `gemini` with the right `-m <model>` flag under an isolated config dir.
  - Gemini has no direct config-dir override, so aimux sets `GEMINI_CLI_HOME` to the
    profile's parent and makes the profile dir itself gemini's `.gemini` (a new optional
    `CliAdapter.configPathFor`). claude/codex profile paths are unchanged.
  - `aimux init` now also hints when `~/.gemini` is detected.
  - Note: Gemini resumes by per-project index (`-r latest`), not by session id, so
    cross-Gemini native resume is not wired into the session list yet.

## [0.20.0] - 2026-06-28

### Added
- **`aimux usage` now includes codex sessions.** Usage scanned only Claude
  transcripts, so codex profiles showed zero tokens and `$0` — a silently
  incomplete report. It now also reads codex session rollouts (final cumulative
  `token_count`, with `cached_input_tokens` split into the cache-read bucket) and
  attributes them to a profile via the same history → `unknown` fallback as Claude.
- **Pricing for OpenAI / codex (gpt-5 family).** Added list-price estimates for
  `gpt-5.3-codex`, `gpt-5-codex`, `gpt-5.5`, `gpt-5.4`, `gpt-5` (plus family
  prefixes) so codex turns are no longer costed at `$0`. Estimates only, like the
  existing Claude/provider prices.

### Fixed
- **`aimux profile remove` confirms before deleting.** It ran `rm -rf` on the
  profile's directory (credentials included) with no confirmation; combined with
  prefix-matched names, a typo could wipe the wrong profile. It now prompts `[y/N]`
  on a TTY (echoing the resolved name + full path). **Behavior change:** in a
  non-interactive shell it refuses to delete unless `-y/--yes` is passed (scripts
  must opt in). `--keep-dir` still removes the profile without touching disk.
- **Handoff locates the codex transcript by exact session id** (the trailing
  `-<uuid>.jsonl`) instead of a substring match a sibling file could win, and only
  trusts the generated summary when the headless summarizer exits `0`.

## [0.19.1] - 2026-06-28

### Fixed
- **Reply watchdog is now an inactivity timeout, not a turn cap.** In the
  live-session API the reply watchdog armed once per `send()` and cleared only on
  the turn's `result`, so a turn that streamed longer than `replyTimeoutMs`
  (default 10 min) was killed mid-work — a long implementation died with "did not
  respond within the time limit" while still actively streaming. It now re-arms on
  every streamed `assistant` event, so it fires only on genuine silence; a
  long-but-active turn keeps going. A stuck/silent turn still times out.

## [0.19.0] - 2026-06-26

### Added
- **Per-session reasoning effort (`openSession({ effort })`).** The live-session
  API forwards a reasoning-effort level to the CLI as `--effort <level>` (e.g.
  `low` | `medium` | `high` | `xhigh` | `max`). Thin passthrough — aimux only
  knows the flag; the caller owns the level. Optional and backward-compatible:
  omit it to keep the CLI's default, and existing `openSession` callers are
  unaffected.

## [0.18.0] - 2026-06-24

### Added
- **Switch your shell to a profile (`aimux use`).** Activate a profile in the
  current shell so plain `claude` / `codex` run under it — the `nvm use` / `pyenv
  shell` model, an alternative to per-launch `aimux run`. Enable once with
  `eval "$(aimux shell-init)"` in your rc (bash/zsh/fish supported), then:
  - `aimux use <profile>` exports the profile's env (the CLI adapter picks
    `CLAUDE_CONFIG_DIR` vs `CODEX_HOME`, plus any profile `.env`) into the
    current shell. No name → interactive picker.
  - Switching profiles cleans up the previous profile's managed vars (stale
    `ANTHROPIC_*` / tokens), so no credentials leak across a switch.
  - Each shell is independent — different terminals can hold different active
    profiles at once, preserving aimux's "any profile, any terminal" model.
  - `aimux shell-init [--shell <bash|zsh|fish>]` prints the wrapper function.
- **`aimux status` / `profile list` mark the in-use profile.** The profile
  activated in the current shell is highlighted with a `▸` marker and an
  `Active here:` summary line (read from `$AIMUX_PROFILE`, ignored if stale).

## [0.17.0] - 2026-06-21

### Added
- **Codex profiles reach full parity with claude.** In addition to knowledge
  (`skills`/`rules`/`memories`), codex profiles now also share:
  - **Session transcripts** — `sessions/` + `session_index.jsonl`, the codex analogue of
    claude's shared `projects/`. Switching codex subscriptions can `codex resume` the same
    session under another profile.
  - **Settings + plugins** — via codex's native config overlay: a symlinked
    `aimux.config.toml` (→ source `config.toml`) layered with `-p aimux`, which codex reads
    but never writes. The mutable `config.toml` itself stays private per profile. No TOML
    dependency, no merge — pure symlink + flag (verified against codex-cli 0.139.0).
- **Provider presets for Anthropic-compatible models.**
  `aimux profile add <name> --provider <deepseek|kimi|glm|qwen|minimax|mimo>` fills the
  provider's `ANTHROPIC_BASE_URL` + model mapping and prompts only for the token. These run
  on the claude CLI (`cli: claude`), so they share the **full claude brain** (skills,
  plugins, settings, memory, transcripts) and you can `--resume` a claude session under
  them natively — switching the model mid-session, no summary needed.
- `aimux init` detects `~/.codex` and pre-registers `shared_sources.codex`.

### Fixed
- **Codex auth shown correctly.** Profile list and `aimux auth status` checked claude's
  `.credentials.json`, so codex profiles showed `✗ no auth` despite being logged in; now
  routed through the adapter (`auth.json`).
- **Codex session names in `aimux agents`** skip the injected context preamble
  (`<environment_context>` / AGENTS.md) and show the real first prompt.

## [0.16.0] - 2026-06-20

### Added
- **Multi-CLI support (Codex first).** A profile can now run a different AI CLI, not
  just claude, selected by its `cli` field. `aimux profile add <name> --cli codex`
  creates a Codex profile; `aimux auth login <name>` runs `codex login` under an
  isolated `CODEX_HOME`; `aimux run <name>` launches Codex with the right model flag.
  claude profiles are byte-for-byte unchanged — multi-CLI is strictly opt-in.
  - **Per-CLI source-of-truth.** `shared_sources: { claude: ~/.claude, codex: ~/.codex }`
    (additive; the legacy `shared_source` remains as the claude alias). Each CLI shares
    from its own source.
  - **Per-CLI share regimen.** claude keeps its denylist (everything except `private`).
    Codex shares an allowlist of knowledge dirs (`skills`, `rules`, `memories`) and
    keeps creds/state (`auth.json`, `config.toml`, `sessions/`, …) private. Codex
    *plugin* sharing is a planned fast-follow.
  - **Codex in `aimux agents`.** Codex sessions are discovered (from rollout files) and
    listed alongside claude sessions with a CLI badge. Resuming routes per CLI
    (`codex resume <id>` vs `claude --resume <id>`).
- **Cross-CLI handoff.** `aimux handoff <sessionId> --to <profile>` continues a session
  under a different CLI when you hit a subscription limit. Because the two CLIs'
  transcripts are mutually unreadable, this is a summary handoff, not a native resume:
  aimux reads the source transcript, summarizes it with the target profile (fully
  self-contained — no external orchestration), then launches the target seeded with the
  summary. The same-CLI path (claude↔claude, codex↔codex) still uses native resume.
- **Public core API:** `adapterFor`/`CliAdapter`, `sourceFor`, `handoffSession`,
  `buildHandoffPrompt`, and `UnifiedSession.cli`. Additive.

### Notes
- Cross-CLI handoff carries the *conversation context*, not the model — the target CLI
  continues with a different model. The transfer is a summary, not a verbatim replay.

## [0.15.0] - 2026-06-19

### Added
- **Live-session core API (`openSession`).** The persistent sibling of
  `runProfileHeadless`: keeps ONE Claude process alive under a profile and drives a
  multi-turn conversation over the verified stream-json protocol. It owns every
  Claude-CLI detail (the `-p` print flags, stream-json framing,
  `--session-id`/`--resume`, `--settings`/`--mcp-config`/permission flags) so a
  consumer asks for a *session on a profile*, never a command line. Supports
  `send`/`interject`, per-turn cost and permission-denial reporting, assistant
  streaming with tool labels, a reply watchdog, and dead-process recovery so a stuck
  turn never hangs the caller. `relocate(toProfile)` switches account mid-session
  (rate-limit recovery) via `--resume`, preserving the conversation — the core
  multi-subscription domain. Also injects `LOOM_TASK_ID`/`LOOM_WORKFLOW_ID` (the
  shared-ID "spine"), same as the headless path.
- `core` barrel now re-exports `openSession`, `buildSessionArgs` and the
  `OpenSessionOptions` / `SessionEvent` / `TurnResult` / `LiveSession` types.

### Backward compatibility
- Purely additive. The new module is lazy — nothing in the interactive CLI imports
  it, and it has no import-time side effects — so standalone `aimux` behavior is
  unchanged. No existing export or signature was touched.

## [0.14.0] - 2026-06-14

### Added
- **`runProfileHeadless()` core API.** Non-interactive launch: pipes stdio and
  captures `stdout`/`stderr`/`exitCode` instead of inheriting the terminal. The
  interactive `launchProfile` is untouched. Injects `LOOM_TASK_ID`/`LOOM_WORKFLOW_ID`
  into the spawned session env so token-pilot / task-journal telemetry can tie to the
  same task (the shared-ID "spine"). CLI-agnostic — the caller passes print/prompt
  flags via `extraArgs`.
- **`usageBySession()` core API.** Per-session usage breakdown (the "spent" source for
  exact per-task cost). Internals refactored into a shared `collectUsageRecords`
  scanner so per-profile and per-session views stay in sync; `summarizeUsage` output
  is unchanged.

### Backward compatibility
- No existing behavior changes. New env vars are read only in the new headless path
  (no env → identical behavior); `launchProfile` / `summarizeUsage` public output is
  untouched.

## [0.13.0] - 2026-06-11

### Fixed
- **Plugin marketplaces no longer fail validation under a profile.** Newer Claude
  Code checks that each marketplace's `installLocation` is literally inside
  `$CLAUDE_CONFIG_DIR/plugins/marketplaces` (string prefix, not realpath). Because
  aimux symlinked the whole `plugins/` directory to the shared `~/.claude/plugins`,
  the shared `known_marketplaces.json` carried `~/.claude/...` paths that don't match
  a profile's config dir — so `/plugin` refresh/update reported
  `corrupted installLocation` and showed stale versions. Plugins still loaded, but
  could not be refreshed from within a profile.

### Changed
- **Per-profile plugin metadata.** A profile's `plugins/` is now a real directory:
  content (`marketplaces/`, `cache/`, `data/`, …) is still symlinked to the shared
  source so plugin bytes stay shared, but `known_marketplaces.json` and
  `installed_plugins.json` are real, path-projected copies whose `installLocation`
  values point inside the profile. The shared source (`~/.claude/plugins`) remains the
  source of truth; the projection is regenerated on sync. A plugin installed from
  within a profile is back-merged (additively) into the source so it propagates to the
  other profiles. Conversion is automatic and lazy on the next `aimux run`, idempotent,
  and never touches the source profile (`~/.claude`); an older aimux treats the new
  layout as a local override and leaves it intact.

### Added
- `core` barrel now re-exports `loadActiveProfile`, `saveActiveProfile`, and
  `getActiveProfilePath` from `@digital-threads/aimux/core`. Additive — lets
  external consumers read/switch the active profile through the public API
  without deep-importing. No behavior change.

## [0.11.2] - 2026-06-08

### Changed
- **Attaching a session from the agents view now mirrors the terminal.** It runs
  `claude --resume <id>` under the active profile — exactly like
  `aimux run <profile> --resume <id>` — so the chosen profile (and its
  subscription) always wins. A still-running background agent is continued with
  `--fork-session` (claude requires it for a live session); a finished or
  interactive session resumes in place under the chosen profile, same session id.
  Removed the previous join/stop special-casing that could land you back on the
  original (possibly exhausted) subscription.

## [0.11.1] - 2026-06-08

### Fixed
- **Attaching now honors the chosen profile.** A live background agent is owned
  by the profile it was dispatched under, and aimux always joined via that owner
  — so switching profile with `p` (e.g. after a subscription ran out) had no
  effect and the row kept showing the old profile. Now, when the chosen/active
  profile differs from the owner, aimux stops the owner's live agent and resumes
  the shared transcript under the chosen profile (billing and `last:` follow it).
  When the chosen profile matches the owner, it still joins the live agent as
  before. To simply join another profile's live agent, make that profile active
  first.

## [0.11.0] - 2026-06-07

### Added
- **Session names from Claude titles.** The agents list now shows a session's
  real title — a user `/rename` (custom-title) takes precedence, otherwise
  Claude's generated ai-title — instead of the raw first prompt. Falls back to
  the first prompt, then a short session id. Titles are read from the end of the
  transcript (where Claude appends them) with a bounded tail read, so the default
  7-day scan stays fast.

### Fixed
- **Escape sequence no longer leaks into a re-attached session.** The terminal's
  Device-Attributes response is drained before handing the tty to Claude, and
  stdin is restored to a clean paused state afterward so the agents TUI no longer
  freezes on return from a session.

## [0.10.0] - 2026-06-07

### Added
- **Per-profile fallback model.** Set a model that Claude falls back to when the
  primary is overloaded or unavailable:
  `aimux profile update <name> --fallback-model <model>` (and
  `--unset-fallback-model`). Applies to `aimux run` and to background dispatch
  from the agents view. `aimux profile add --fallback-model` and `clone` carry it
  too. Maps to Claude's `--fallback-model`.
- **`aimux agents` live view.** The session list now refreshes on its own while
  agents are working (state transitions and newly dispatched agents appear
  without a keypress), with an animated spinner on running rows.
- Short-id column and clearer status labels in the agents list.

### Changed
- **Agents view is now near-instant to open.** Profile token/$ usage
  (`summarizeUsage`) is no longer computed on the render path and is skipped
  entirely when no API-endpoint profile is present — previously it scanned every
  transcript on every open/return (several seconds on busy machines) for a result
  that is only shown for API profiles.
- Faster re-scans via a per-file parse cache and an in-process list cache, so
  returning from an attached session paints immediately.
- Agents view restyled to match Claude's own agents UI (status glyphs, header
  rules, selected-row accent, footer) while keeping aimux's multi-profile status
  bar, rate limits, profile colors, pinning, grouping, filtering and peek.

### Fixed
- **Dispatching a background agent no longer tears down the TUI.** `n` → prompt →
  Enter now runs in place and refreshes the list, instead of unmounting the view
  and dumping the raw `backgrounded · <short>` banner into the terminal.
- Compaction-continuation and `<local-command-stdout/stderr>` lines are no longer
  used as session names.

### Known issues
- A terminal Device-Attributes response (`;…c`) can still leak into the prompt
  when re-attaching to a session a second time (cosmetic).

# Crashed Live
Live Valorant lobby tracker: ranks and stats for everyone in your match. Unofficial. Not affiliated with Riot Games.

Releases: bump `version` in package.json, then `git commit -am "x" && git tag vX.Y.Z && git push && git push --tags`. GitHub builds the installer and the installed app updates itself. Install only the `CrashedLive-Setup.exe` from the GitHub release (the portable exe cannot auto-update).
Local build: `npm install`, then `npm run dist` (Windows).

## 1.1.0
- New: Tracker tab. Your own tracker site (Settings -> Website URL, default https://www.crashed.cc/track-123) runs inside the app: profiles, RR graph, leaderboard. Clicking a player in the live lobby opens their profile there (ctrl+click opens the browser). The access code from Settings is filled in for you.
- New: your own name now shows in the lobby (it used to be "You") and links to your profile like everyone else.
- The embedded page can only ever load your own site; links to other sites open in the browser.

## History (before the rename)
Versions 1.1.0 to 1.3.0 were released as "Valorant Side Tracker". The act-wide stats below shipped in 1.3.0, so Crashed Live 1.0.0 already includes them.

## 1.1.0
- Fixed: a rate limited or failed rank lookup was cached as "unranked" for the whole session. Failed lookups are now never cached and are retried every 20s; rank and stats expire after 5 / 10 minutes.
- Fixed: if the match lookup failed once, the app stayed on the error until you pressed refresh.
- New: map + mode header, team average rank, last 5 ranked results per player.
- New: Settings -> Website URL. Set it to your tracker site and clicking a player name opens their profile there.
- New: Settings -> Show on match start (pops the window up without taking focus).
- Unchanged on purpose: pre-game is never called, and hidden (streamer mode) players' names are never requested.

## 1.2.0
- Live match on your website: the app POSTs the match to `<Website URL>/api/live`; `live.html` on your site shows it (map, both teams, ranks, stats, form). Clicking a name there opens that player's tracker page on your site.
  - Site files are in `site/`: copy `site/api/live.js` to your project's `api/` folder and `site/live.html` next to your `index.html`, then redeploy. It uses the same Redis and `ACCESS_CODE` as `api/val.js`.
  - In the app: Settings -> Website URL, and Access code if you set `ACCESS_CODE`. The line under the URL says whether sending works.
- Auto update (installer build only, not the portable exe): edit `build.publish` in package.json (GitHub user + repo), push the project to that repo, then to ship a change bump `version`, `git tag vX.Y.Z`, `git push --tags`. `.github/workflows/release.yml` builds and publishes it, and the installed app updates itself.

## 1.3.0
- New: whole-act stats. K/D, HS%, ACS and ADR are now computed from every ranked game of the current act (not just the last 5). The last 5 still show instantly, then each player's numbers widen in the background. A line under the stats shows how many games they are based on (for example "This act · 42 / 57 games").
- New: Settings -> Stats depth: Last 5 games, Last 20 games, or Whole act (default).
- New: finished matches are cached on disk (userData/matchrecs.json, newest 6000 kept), so people you have seen before, and your own games, load instantly.
- Limits: at most 150 ranked games per player are read. Players are read in small round-robin turns, 3 requests at a time, so a full lobby takes a few minutes the first time.
- The site payload now also carries the game count and scope (`n`, `scope`). `site/api/live.js` ignores them until you add them to its `clean()` function.

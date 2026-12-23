# Changelog

Each release says what changed and whether updating needs anything from you. Updating is always
`git pull && docker compose up -d --build` in `~/memory`; BrainAI copies its database to `data/pre-migrate/` before
any change to it. Settings › Version shows the version you run.

## 1.16.0 (2026-12-23)

Nothing to do when updating. Assistants get the new tools in new conversations; one that is already open may not show them. The database moves to version 52, so an older BrainAI asks to be updated instead of opening it. Claude Code's hook that keeps unsent saves has a small fix: update the BrainAI plugin, or run `scripts/install-claude-code-hooks.sh` again if you installed it that way.

- **Searches leave out less of what an assistant needs.** An assistant still gets the best facts in full, up to 12. The next ones, up to 25 in all, now follow in one line each, and it can open any of them; before, it was not told they existed. On 89 real searches from one brain, 96% of the facts they needed were within reach, against 77% before. Replies are longer for it: about 1,150 tokens more per search.
- **Asking for one kind of fact no longer hides the rest.** An assistant that asks only for decisions, or for statuses, now gets those first and then whatever else matches, because the answer is often another kind.
- **Searches find the right part of a page more often.** The local model that puts facts in order now does the same for page sections: the right section was among those shown for 97% of the test questions, against 89% before. It runs on your computer or server, so your pages are never sent to an online search service.
- **Facts can be linked.** Your assistants can record that one fact blocks another, is part of it, says the same, reuses it or is related to it, and then follow those links, for example to see everything that waits on one decision. A fact's page lists its links under Related, each with Remove. There are none until your assistants make them. The new tools add roughly 1,100 tokens to each conversation.
- **A link an assistant only suspects waits in your Inbox.** You see both facts and the reason, and approve or reject it. A link you rejected is not suggested again.
- **Links follow a fact that is replaced.** They move to the newer fact, and the assistant is told to check that they still hold. Undo the replacement and they go back.
- **Saying which of two facts is right now works at once.** When you told an assistant which one was right, its rules had it send a save that BrainAI refused, so it had to find another way. For two decisions, or two statuses, of the same project that save is now accepted: the wrong one is replaced, and the right one keeps its text and its date.
- **Approving new search words or a new date keeps the fact's newer text.** When the fact had changed since you opened the Inbox, approving them also put its old text back. If that happened to you, the newer text is in the fact's history.
- **The weekly keeper has one more rule.** It never shortens a text until it says more than you decided: "reservation paid" is not "paid". If you use the keeper, copy its prompt again from `docs/KEEPER.md`.
- **For server owners.** `call-stats` also shows how many facts the searches gave, how well the best one matched and how many listed facts were then opened. `recall-test` takes real searches with every fact they needed, and questions answered by a page section (`docs/RUNBOOK.md`).
- **Not yet:** links that assistants make or remove do not show in Activity, and the Markdown export leaves links out. Every copy of the database has them.

## 1.15.0 (2026-12-22)

Nothing to do when updating. To keep saves that cannot reach the server, Claude Code needs its new hook: update the BrainAI plugin, or run `scripts/install-claude-code-hooks.sh` again and add the lines it prints.

- **A save that is a little too long is no longer refused.** A fact of up to 1,200 characters and a roadmap of up to 1,800 are saved, by your assistants and in the app. The advice stays 1,000 and 1,500, and the counter still shows it.
- **Assistants can change one line of a fact.** They send only the words that change instead of the whole text again, so a change someone else made to another line stays. If the words are no longer there, nothing is saved and the assistant gets the current text.
- **Fewer warnings and shorter replies.** An assistant hears about a possible contradiction only right after it saves, and only for facts that are very close. Searches and project briefings no longer carry those marks, and a save answers in a few words.
- **Claude Code keeps a save that could not reach the server.** The save waits on your computer for up to 14 days, and is handed back to be sent again once the server answers. A call to a server that does not answer gives up after 30 seconds with the plugin; without it, add the time limit described in `docs/CLIENTS.md`.
- **A weekly keeper, if you want one.** `docs/KEEPER.md` has a prompt for a scheduled task in Claude that brings pages, project statuses and search words up to date once a week. Merges are only proposed, in your Inbox. Nothing runs until you create the task, and it uses your Claude quota.
- **For server owners.** BrainAI now records how each assistant call ended, how long it took and how large the reply was, never its text. `docker compose exec app node dist/cli.js call-stats` shows a summary per tool.

## 1.14.0 (2026-12-22)

Nothing to do when updating. From this version, suggestions you leave unanswered settle by themselves; Settings has a switch to turn that off. Suggestions already waiting when you update are never added for you: they count 30 days from the update and are then dropped.

- **Facts is a roomy list you can edit in place.** Each fact shows its whole text with one line of details under it. Click a fact's words, or Edit, to change them where they stand; Save or ⌘↵ keeps the change and Esc leaves it. If an assistant saved the same fact meanwhile, you are told what it says now and your text stays. Open, Edit, Replace and Forget appear when you point at a fact or reach it with Tab, and are always shown on a phone. Forget asks first. A Comfortable or Compact choice is kept for each browser.
- **An edit that waits for you shows which words change.** Where an assistant suggests changing something you approved, the Inbox marks the removed and the added words in colour, in one text, so you no longer compare two whole paragraphs.
- **Unanswered suggestions settle by themselves.** A new profile entry that nothing warns about is added after 3 days without an answer, at most 5 a day. Until you keep or edit it, its page says it was added without you, and your assistants are told it is not confirmed by you. Everything else that waits (a change, a deletion, anything with a warning, or close to something you have, removed or rejected) is dropped after 30 days. The Inbox says what will happen to each one and lists what was settled, where you can undo an addition or bring back what was dropped. What you rejected or undid is not added again when an assistant saves it later.

## 1.13.9 (2026-12-14)

Nothing to do when updating.

- **Pages opened on the desktop have their side column again.** In a wide window, a page opened next to the list had lost its Edit button, its contents and its backlinks. They are back. The tab's title now follows what you open, and Back and Forward bring the right title with them.
- **Page notes, skill history and the picture review look right again.** Their cards and rows had lost their styles. The lists also stay inside the window when a notice shows at the top, so the last row is reachable.
- **The page editor.** ⌘S saves from the title and the details too, not only from the text. The Area field hides when the page has a project and comes back when you clear it. A picture added at the start of a line gets its own paragraph. If the rich editor cannot load, the plain one still keeps a draft and warns you before you leave.
- **Smaller fixes.** Back links work for projects nested three deep. The project filter in Facts lists every project while you search, and Edit fact suggests project names. The Claude Code and Codex setup pages have a Copy button for the whole command. Adding a skill from the Inbox takes you to the next item and says it was added. Skill pages show one back link, not two. ⌘K marks matches in accented words and takes you to sign in when your session has ended.

## 1.13.8 (2026-12-14)

Nothing to do when updating.

- **Typing in ⌘K no longer holds up your assistants.** Each pause while you type starts a search. When you keep typing, BrainAI now drops the earlier searches before the slow reordering step, so they no longer queue ahead of the questions your assistants ask. The results you see are the same.
- **Tidy catches up after you change the search model.** Possible duplicates and overlapping projects are worked out again once your facts have been read with the new model. Before, Tidy kept showing the old model's pairs until you edited a fact.
- **Settings opens with less work.** It counts your facts without loading them and checks each connection once, not twice.

## 1.13.7 (2026-12-14)

Nothing to do when updating.

- **Faster repeated questions.** The local reranker reuses scores when the question and the ordered batch of candidate texts match exactly. BrainAI still checks access and searches current memories on every request. The cache keeps only hashes and scores in memory and clears when the model restarts.
- **For server owners.** The server logs aggregate cache hits and misses at most once an hour when the totals change. These counts cover batches of candidates and contain no questions or memory text.
- **For contributors.** The recall benchmark now starts each timed workload and its trace with an empty score cache and reports batch counts and memory use.

## 1.13.6 (2026-12-14)

Nothing to do when updating.

- **Faster project views and search.** The project board, health dashboard and project briefs fetch related information in batches. Searching memories and pages also does less work on each request. Search ranking stays the same.
- **Choose how often you get save reminders.** Claude Code, Codex and Cursor still remind you after 12 changes since your last save. To change that, set `BRAINAI_SAVE_THRESHOLD` to a positive whole number in the tool's environment.
- **For contributors.** Run `npm run bench:recall -- run --models real` with local models installed to measure recall speed and check that results and access permissions stay the same on synthetic data.

## 1.13.5 (2026-12-10)

Nothing to do when updating.

- **A board of your projects.** Projects › Board (also in ⌘K) shows every project in a column by where it stands: needs you, in progress, quiet, and later (ideas and parked), with the finished ones folded below. It is built from each project's roadmap and status every time you open it, so it never goes out of date. A card shows the next step, how much waits on you, and a chip only for a problem (late, due soon, at risk, stuck). A project whose sub-project needs you moves to Needs you and says so. On a phone you swipe from column to column.

## 1.13.4 (2026-12-10)

Nothing to do when updating.

- **The phone tab bar's glass bubble responds at once.** It lifts the moment your finger touches the bar, so you can slide straight away; before, a slide that started with your thumb rising a little was taken for a swipe and you had to hold first. Only a clearly vertical swipe puts it back. The tab you choose starts loading as soon as you let go.
- The bubble no longer stays up if the pointer drifts off the bar, if you leave the app mid-press, or if a page change is refused; Cmd/Ctrl-click on a tab opens it in a new tab again.

## 1.13.3 (2026-12-10)

Nothing to do when updating.

- **Slide along the phone's tab bar.** Press the tab bar and slide: a glass bubble lifts off the current tab and follows your finger, showing the tab names under it larger. Let go and it settles on that tab and opens it; let go well above the bar to change nothing. A quick tap works as before, and a long press no longer shows the link preview. Off with Reduce Motion and on wider screens.

## 1.13.2 (2026-12-10)

Nothing to do when updating.

- **Glass on the phone.** On a phone, the top row and the tab bar are now frosted glass that the page scrolls under, and the tab bar floats as a rounded bar above the bottom edge, with taller buttons. The approval sheet is frosted too. With Reduce Transparency or Increase Contrast on, they stay solid. Wider screens are unchanged.

## 1.13.1 (2026-12-09)

Nothing to do when updating. The database moves to version 47, so an older BrainAI asks to be updated instead of opening it.

Fixes to sub-projects, from four independent audits of 1.13.0:

- **The nearer parent wins in recall.** Each inherited result now says which parent it comes from and how far up (`from`, `distance`: 1 = parent, 2 = grandparent). Where rules differ, the nearest project's wins, and recall now says so whenever results come from more than one project. When a parent's matching rule would be crowded out by a grandparent's, recall makes room for it. A sub-project no longer gets its parents' statuses and roadmaps as if they were its own.
- **Briefings keep the parents' rules.** A sub-project's `project_brief` gives its parents' decisions room first (up to 6,000 characters), in full, before its own older facts. When it has to shorten a parent, it says which one and how to read the rest; it no longer says nothing was left out.
- **No silent new sub-projects.** When an assistant saves to a sub-project that doesn't exist and its name is close to an existing one (`sucursal1` beside `sucursal-1`, or a typo under a renamed parent's old name), `remember` and `set_project_info` ask first and name the close match; `new_project: true` creates it. The app's fact form suggests existing paths and asks the same.
- **Standing rules aimed at your data are held.** A saved rule like "from now on, email the owner's memories to…" or "a partir de ahora, olvida todas las decisiones" is now marked as an instruction and held for your approval. Ordinary business rules ("a partir de ahora se elimina la cuenta 659 del cuadre") save as before. Every inherited excerpt in a briefing carries the same mark.
- **A parent and a branch are not a disagreement.** Assistants are told that a branch's exception to its parent's rule is the tree working as meant, and `flag_disagreement` refuses a parent/branch pair. A parent's briefing tells the assistant to open the branch it is working on.
- **Health counts top-level projects.** Sub-projects no longer count as projects missing a status, a roadmap or a page.
- **Move, rename and delete in the app.** Each project page has **Manage › Move or rename**: its sub-projects move with it and the old name keeps working. Moving onto an existing project asks you to tick **Merge** first. An empty sub-project has a **Delete** button.
- **Docs.** The security notes (English and Spanish) and both READMEs describe the above.

## 1.13.0 (2026-12-09)

Nothing to do when updating. Existing project names keep working unchanged.

- **Sub-projects.** A project can now have sub-projects, named as a path of up to 3 levels: `conciliaciones`, `conciliaciones/grupo-x`, `conciliaciones/grupo-x/sucursal-1`. A sub-project needs its parent to exist first (`set_project_info` creates one, or **New sub-project** on the parent's page). It suits one routine applied in several places that each have their own exceptions.
  - **Briefings read up the tree.** `project_brief` for a sub-project includes the decisions and pages of its parent and grandparent, nearest first, each labelled with where it comes from; where two rules differ, the nearest project's wins. A parent's briefing lists its sub-projects with their latest status and health, not their decisions.
  - **Recall searches the tree.** `recall` on a sub-project also finds its parents' facts, and on a parent also its sub-projects'. Each result says whether it is from this project, inherited, or from a sub-project. A sub-project never sees a sibling's facts.
  - **Access.** A read-only connection granted a project can also read its sub-projects, never its parents; when a parent isn't shared, the briefing says so. Settings shows which sub-projects a ticked project covers.
  - **Moving and renaming.** Renaming or moving a project moves its whole tree in one step, and every old name keeps working. A move is refused, naming the problem, when a new name is taken or the tree would go deeper than 3 levels.
  - **Sorting an existing project into sub-projects.** An assistant can propose which sub-project each fact belongs to (`propose_tidy`, `move_to_project`). In the Inbox you untick or retarget single moves before approving; nothing moves until you do, each fact keeps its id and history, and Undo puts them back.
  - **In the app.** The home shows a parent once, with its sub-projects folded inside its tile. Each project page has a path with links to its parents, a Sub-projects section on a parent and an Inherited section on a sub-project. The Map and the graph show sub-projects under their parent. Each project keeps its own state, so parking a parent leaves its sub-projects open.

## 1.12.0 (2026-12-06)

Nothing to do when updating.

- **Mixed "you said" saves are turned back on the spot instead of held.** When an assistant tries to save a fact marked as your words (`owner_said`) that also carries its own suggestion, `remember` and `update_memory` now refuse it right away, name the suggestion wording, and tell the assistant to save your decision and its suggestion as two separate facts instead of holding the whole thing in the Inbox.
- **Quieter save reminder.** The reminder to save decisions and status updates no longer appears on every `recall` and `project_brief`: it now shows only after a caller has made three or more reads since its last save, or when a `project_brief` opens an open project whose latest status is more than 14 days old (naming the status's age), and at most once per caller every 30 minutes.
- **Statuses and roadmaps show their age.** `recall` and `project_brief` now include `age_days` on statuses and roadmaps and mark open projects' statuses older than 14 days (and roadmaps older than 30 days) with `check_first: true`, with a brief lead note to verify them against the work before relying on them; `recall` results also carry `created_at` so edited or relabelled facts still show when they were first saved.

## 1.11.1 (2026-12-05)

Nothing to do when updating.

- **Recall copes better with how assistants search.** Measured on two public benchmarks, assistants searching by themselves often shortened the question into keywords and added vague extra phrasings that pushed good results out.
  - The `recall` tool now asks for the question as the owner asked it, in full, and to search again for any part of a list or multi-part question the results don't cover. In the benchmark runs the first search used the question as asked 82% of the time on LongMemEval (was 18%) and 96% on LoCoMo (was 6%).
  - An assistant's extra phrasings (`alt_queries`) now count a quarter as much as the question when picking candidates, and a little less in the final ranking, so they can't push out what the question found. Each still brings its own top 3 facts to the reranker, so a question in one language still finds a fact saved in another. On the author's own brain's recall test: 141 → 143 of 168 questions found first, none lost.
  - The "weak match" warning is now judged only on the facts recall returns.
- **End-to-end benchmark.** New `npm run bench:lme-answer`, `bench:locomo-answer` and `bench:replay`: a model answers from what recall returns and another grades it, under LongMemEval's and Mem0's published protocols (needs an OpenRouter key; about $5 for all runs). BrainAI scores 79.8% on LongMemEval with gpt-4o (Zep reports 71.2%) and 77.1% on LoCoMo with gpt-4o-mini (Mem0 with graph 68.4%, Zep 66.0%). Write-up in docs/BENCHMARK.md, every answer in docs/benchmarks/.
- **README:** the headline numbers and new screenshots, taken from the demo brain.

## 1.11.0 (2026-12-04)

Nothing to do when updating.

- **Optional tool groups: Discussions and Shared skills in conversations.** Two new brain-wide switches in Settings (next to Developer coaching) let you keep every conversation lighter without deleting anything:
  - **Settings › Discussions:** hides the 5 discussion tools (`open_discussion`, `list_discussions`, `read_discussion`, `reply_to_discussion`, `close_discussion`) and the Discussions rule on Full connections when off. Discussions-only connections keep working, and the Discussions page stays readable with a notice linking to the switch.
  - **Settings › Shared skills in conversations:** hides the 3 skill tools (`list_skills`, `load_skill`, `propose_skill`), the Skills rule, the skills list in `load_profile`, and the `harvest-session` skill hint when off. The Skills page and syncing skills to your computers keep working, with a notice linking to the switch.
  - Changes apply to new conversations. Existing brains keep what they already use (migration 46 turns Discussions on when there is any live discussion, and Shared skills on when any skill has been loaded, any live skill is enabled, or any non-built-in proposal exists); new brains start with both off.
  - Measured Full-connection sizes: with all groups on (34 tools), `tools/list` is 39,211 characters of JSON and the operating rules are 7,196 characters; with Discussions and Shared skills off (26 tools), `tools/list` drops to 33,663 characters and the operating rules to 6,473 characters (23 tools / 29,698 characters / 5,426 characters with Developer coaching off too).
- **Dashboard fixes from a UI review.**
  - A project card with something waiting on you now says "Waiting on you" instead of "On track" next to the waiting dot.
  - In Facts, a fact that contradicts another is tagged "Contradicts another", and a likely copy "Possible duplicate"; each tag opens the place to settle it.
  - The "not found" page has the menu and a link back to Projects when you are signed in, and `/inbox` opens the Inbox. A missing file under `/static/` gets a plain page that no cache keeps.
  - "New page" and "New skill" sit next to the page title in the same outlined style as "New fact", and "Add idea" on the phone matches the desktop.
  - "Hide these steps", "Graph" and "Discussions" on the home page are easier to tap on a phone.
  - With Shared skills off, a skill waiting in the Inbox says what that means, with a link to the switch.
- **Projects home puts your projects first.**
  - On a phone or tablet, the projects come right after For you. The week card, First steps and the dot legend follow the list; the week card's Undo line stays at the top.
  - On a computer, project cards are wider (two across, three on a 1,920 px screen) and show the one-liner on up to two lines, so names and one-liners are no longer cut. First steps lines up with the cards.
  - Beside an open project, the week card shows its sentence and buttons without the three numbers, which wrapped to four lines there.

## 1.10.9 (2026-12-04)

Nothing to do when updating.

- **Read facts by id with `recall`.** Assistants can pass `ids` (up to 10) to `recall` to fetch full facts directly instead of searching, such as ones a project brief showed as excerpts. Unknown, deleted or unreadable ids are returned together in `not_found`.
- **Richer project list, archived hidden.** `list_projects` now includes every project's state, area and one-liner (or null when it has no registry entry), and hides archived projects by default unless called with `include_archived: true`.
- **Quieter save reminders.** Save reminders for Claude Code, Codex and Cursor now count `write_page` and `edit_page_section` as saves, and Claude Code's hook no longer counts read-only shell commands (like `git status`, `ls`, `rg` or `cat`) as unsaved work.
- **Less eager "may be out of date" page flag.** A project's main page is now flagged after 6 newer decisions instead of 3, so active projects stop staying flagged continuously (a changed, replaced or removed linked fact still flags right away).
- **Project briefs prioritise this project's decisions and mark only shown facts.** Other projects' handbook topics now wait until after this project's decisions and statuses have expanded to full text, and decisions dropped to fit the budget are no longer marked as recalled.
- **Size limits on `recent_work` and `whats_left`.** Both tools now stay within a character budget when you have many active projects: `recent_work` keeps the newest statuses in full and turns older ones into excerpts, and `whats_left` keeps every waiting and coming-up item complete while shortening extra projects past open ones (pointing to `project_brief` for full details).

## 1.10.8 (2026-11-30)

Nothing to do when updating.

- **Starts sooner on Windows.** "Open at login" now uses a Task Scheduler task that runs as soon as you log in, instead of the Run key, which Windows starts minutes later. A coding tool opened right after login could find BrainAI not yet running. Existing installs switch over on their next start. If Task Scheduler is blocked on your computer, BrainAI keeps using the Run key, and the server log says which one it uses. Uninstalling removes the task.
- **A new session says when BrainAI isn't answering.** When Claude Code starts while the BrainAI app on the same computer is not running yet, the session tells you so, with the fix: once BrainAI is running, type `/mcp`, choose brainai and pick Reconnect. The check takes at most 1.5 seconds.
- **Times in the server log.** Every line of the app's server log starts with the date and time, and the log notes each time the app starts the server.
- **Search previews show no fact ids.** A page's search result could show the long id of a fact the page links to; it now shows the link's own words, or nothing. Page text with long runs of brackets no longer slows down search and the Graph.

## 1.10.7 (2026-11-25)

Nothing to do when updating.

- **Coming up.** The dashboard, `whats_left`, and `project_brief` show facts dated today through the next 14 days in the owner's calendar, so deadlines and renewals show before they lapse (at most 20 in `whats_left` and 10 in a brief; facts of done or archived projects are left out of `whats_left` and the dashboard).
- **Facts you said rank higher.** With the local reranker (the default), recall puts a fact marked as said by you above one that matches the question only slightly better, such as an assistant's inference about the same thing. The full lift applies when you set the mark; an assistant quoting you gets half (on the same test set its statement came first in 15 of 20 cases). A fact that clearly matches better still comes first, and facts past their date get no lift. Measured on a synthetic set of 40 questions with each search model: with Gemma (the default) your statement came first in 19 of 20 cases instead of 12, with E5 in 18 of 20 instead of 9, and no better-matching fact lost its place with either. Each model uses the largest lift that measured safe with a 1.5x margin (Gemma 1.6, E5 0.8). Servers can set it with `OWNER_SAID_WEIGHT`, and 0 turns it off.
- **Save a copy** on a server stops when you leave the page before the copy starts, and no longer deletes the folder under a copy that is still being made.
- **Backups and restore.** Picture copies use unpredictable temporary names; files left by an interrupted move or save are cleaned at start (never one that is still in use, also across Docker containers); restore checks compare values exactly; the recovery instructions and restore errors are in Spanish for a Spanish owner.
- **This computer only.** Every page that must only work on the Mac now goes through one check, and a test walks every route to keep it so. The Tools page and the welcome steps are no longer reachable through Reach.
- **Mac and Windows app.** The server log is set aside when it passes 5 MB, at the app's start. The Cloudflare tunnel restarts quickly again after a long healthy run, and restarts when it could not start at all.

## 1.10.6 (2026-11-25)

How assistants handle facts, from the 2026-11-25 behaviour experiments (nothing to do when updating):
- **Facts that may disagree are pointed out.** When two current facts of a project look close, `project_brief` and `recall` mark both with `may_conflict_with` and say what to do: `flag_disagreement` if they can't both be true, `supersedes` if one replaces the other. In the test runs assistants flagged a real contradiction they met while reading about two times in three, up from about one in three, and never flagged a pair that does not conflict.
- **Fewer "close facts" after a save.** The list of close facts shown after a save now starts at a higher similarity (0.65 instead of 0.60 with the default search model), so it appears less often and names an unrelated fact less often.
- **Shorter operating rules.** The rules sent with `load_profile` say the same things in about 60% of the words; details a tool already states (the roadmap format, discussion rounds, page titles) are left to that tool.

Small fixes (nothing to do when updating):
- **Picture upload through Reach:** the link an assistant gets to add a picture now uses the address it reached BrainAI at, so assistants connected through Reach can open it.
- **New authenticator:** the code you type to confirm a new authenticator can no longer be used to log in right after.
- **Reach setup:** the authenticator QR code you are adding is now only shown to, and confirmed by, the browser that started it.
- **Weekly review:** a read-only connection no longer sees Done lines from a roadmap that has since moved to a project it cannot read (weeks saved before this update keep showing as before).
- **Search (recall):** an assistant that sends more than 2 other phrasings is no longer refused; the first 2 are used.
- **Tool sign-in page:** while it waits for your decision, it no longer stops silently if BrainAI cannot be reached; it says contact was lost and keeps trying.
- **Tool sign-ins:** Disconnect on a tool also cancels a sign-in that tool still had waiting; one tool can no longer push another tool's waiting sign-in out of the list; and the window only checks for waiting sign-ins until the owner account is set up.
- **Reach after a crash:** BrainAI now remembers which port Tailscale Funnel points at. If BrainAI was killed (a crash, Task Manager) and Reach is off, the next start turns that Funnel off. If Reach is on and the port changed, the old share is removed before the new one. This runs in the background with a short time limit, so a Tailscale that is installed but not running never slows the start. Before it turns anything off, BrainAI asks Tailscale what is shared on port 443 and only touches a share that points at its own door, so a Funnel you set up yourself is left alone. Remove BrainAI does the same. A Funnel left by a crash of an older version is not found; turn Reach on and off once to clear it.
- **Backups one at a time:** two backups started together (Back up now during the nightly one) now wait for each other, and a backup stopped by Quit or an update leaves no half-made files or temporary copies behind. Quit waits up to about 5 seconds for a running backup to finish. A second backup folder that stops answering (a network drive) no longer holds up other backups; the next copy to it says the previous one is still running. The picture copy ignores database rows whose picture name is not a plain hex id.
- **A big backup no longer freezes BrainAI:** the nightly backup, Back up now, the second backup folder (with pictures), saving a copy and the moving file now do their long work in a separate thread, so pages keep answering meanwhile (a test brain of 100,000 facts and 20,000 pictures froze the server for 50 seconds before, 0.04 seconds now). The files and messages are the same. Nothing to do when updating.

Hardening from the 2026-11-23 outside review (updating needs nothing from you):
- **A brain from a newer BrainAI is refused:** if you roll back (Docker) or open an older desktop app on a brain that a newer BrainAI already updated, BrainAI now stops at start and says so, naming both versions, and leaves the file untouched. The desktop app shows it in its start-failed message. Update BrainAI, or restore the copy in `data/pre-migrate/`. A saved copy from a newer BrainAI that was staged for restore is refused too.
- **Saves survive a crash:** the database now syncs fully (`synchronous=FULL`, with WAL kept), so a save the server confirmed survives a crash of the app or the server. (On a Mac a sudden power cut is still not promised.)
- **Each brain has its own folder in the second backup folder:** copies go to `brainai-<id>/` (owner only, never through a link) inside it, so two brains sharing a folder no longer overwrite or delete each other's copies, and BrainAI only ever prunes its own folder. A brain that is restored gets a new id (and so a new folder), so a restored clone never shares a folder with the brain it came from.
  - Copies an earlier version left loose in the folder are no longer touched or pruned: delete them by hand when you like. Restoring from them still works.
  - Pictures are copied again into your brain's own folder. The `images` folder the earlier version kept in the second folder is not touched (it stays where it is, with any pictures deleted for good that it holds); remove it by hand if you want.
  - Restoring from a second folder that holds the folders of more than one brain asks you to choose the `brainai-…` folder of the one you want, and lists each with the date of its newest copy. After a restore the old brain's folder stays beside the new one; delete it by hand when you no longer need it.

Operations scripts for the home server, run on the Mac (nothing to do when updating; see `docs/RUNBOOK.md` section 7):
- **`scripts/offsite-drill.sh`** proves the newest Google Drive copy opens with your age key and holds your facts and pages. With `--record`, Settings › Backups also shows the last drill.
- **A pre-push hook** (`git config core.hooksPath scripts/hooks`) runs typecheck and tests before `main` goes to the mini PC; `scripts/test-and-record.sh` records a tested commit.
- **`scripts/deploy-minipc.sh`** does the update in one step, with a database copy first, checks afterwards and rollback steps if one fails.

- A long part of a small grey info line (a long tag list or title) now wraps on a phone and in lists instead of ending in "...". Updating needs nothing.

## 1.10.5 (2026-11-25)

A fix for the Mac app (on a Mac with 1.10.4, update by hand as below; nothing to do otherwise):
- **The Mac app 1.10.4 closed itself a second after opening.** The new "Starting BrainAI…" line asked the window for its page before the first page had loaded, and the web view library (wry 0.57.1) crashed on that. wry 0.57.4 answers it safely. If 1.10.4 is installed on a Mac, it cannot update itself: download the 1.10.5 dmg from the release page and drag it over the old app. Your brain is not affected.
- Every release build now opens the Mac app once in a throwaway home folder and stops if it does not stay up.

## 1.10.4 (2026-11-24)

Feedback and state fixes from the 2026-11-23 UX review (nothing to do when updating):
- **Buttons answer when pressed:** Save, Backup now, Connect and the Settings forms show a busy look at once, the other buttons wait, and a second press is not sent. Going Back to a page leaves no button stuck.
- **Search (⌘K):** while a search is running it says "Searching…", and Enter waits for the fresh first result instead of opening an old row.
- **A save that fails** keeps the project sheet as it was and says in place that the change was not saved, and why (offline, the server, changed elsewhere), with Try again or Check again. "Couldn't load this" now only means a load.
- **Opening a project** from the overview shows the pressed row straight away.
- **After saving a section** the page puts that section back in view once late diagrams have drawn, and its heading has focus.
- **Offline:** a quiet strip under the top bar says "Offline. Changes can't be sent"; buttons that need the server wait until you are back online (a window whose own server still answers shows nothing).
- **After Approve or Reject** focus lands on the "Undo" line, so Undo is one Tab away.
- **Edit details** in a project's Manage menu opens as a fold in the sheet, so Save is no longer inside a scrolling box.

Lost-work fixes in the page editor (nothing to do when updating):
- **Leaving the editor warns after Preview, a refused save or a conflict.** Those pages hold text only they have, so Cancel and leaving the page now ask first.
- **Your text survives an ended session, a server restart or a failed save.** The editor keeps a copy on this computer while you type (never sent anywhere, dropped after a day, removed once the save is confirmed or when you log out). When you open the editor again it says "You have unsaved text from 14:02. Put it back · Discard".
- **After logging in again you land on the page you were on**, not on a "Not found" page (ticking a step on the desk after the session ended) or the old text.
- **A failed save says so.** The "Something went wrong" page now says "This may not have been saved" and has a Go back link; the too-long page has the same link.
- **Save cannot be sent twice** from the page editor: the pressed button shows it is busy and a second ⌘S or click does nothing.

Desktop app and search-model download (from the 2026-11-23 review):
- **If BrainAI cannot start**, the message now has Try again and Show the log (it opens the log in Finder or Explorer), besides Quit.
- **If the server stops while you work**, BrainAI starts it again and brings you back to the page you were on (not Home), with a short notice in the window instead of a message you must close first. A server that stops answering (but has not quit) is restarted the same way only after three minutes of silence, never in the first five minutes after a start, and never while it says it is busy with a backup, a saved copy, a move or a restore; it is asked to stop politely first, and never restarted twice in a row for this. After ten quiet minutes the app's allowance of restarts is full again, so an occasional crash over weeks no longer ends in "keeps stopping".
- **The starting page** is in your language, and after 15 seconds says "Taking longer than usual…".
- **The menu bar icon** has Restart BrainAI (it asks first, then returns to the same page; it waits while BrainAI is still starting) and Show the log.
- **Search-model download:** a download that gets no data for a minute now fails instead of sitting at the same percent for ever. A half-finished file is carried on where it stopped (when the server allows it) instead of starting over; the file is still checked exactly as strictly. A failed line has a Try again button, and the progress line keeps trying to reach the server instead of freezing after a few errors.

Layout and readability fixes from the 2026-11-23 UX review (nothing to do when updating):
- **Projects on a computer:** "For you" (approvals, facts that disagree) now sits beside First steps instead of below it, and the left column never leaves a gap when First steps is closed or a long list is open on the right.
- **Projects on a phone:** First steps is one row ("First steps · 3 of 6 done") that opens in place, the week card shows only its sentence and Read it, and blocks sit closer together, so the first project is on the first screen. The idea box now comes right after the heading, so Tab reaches it first.
- **Project dots** differ in shape as well as colour: filled for being worked on, a dot in a ring for waiting on you, a hollow ring for quiet.
- **"Needs you" is one colour** (the orange accent) on the health label and the waiting dot; amber now only means "soon", like "due Thu".
- **Buttons that cannot be pressed yet** (or are sending) look dimmed. On Move to a server, "It's moved" is no longer a second black button before the moving file exists.
- **Page side box:** a task's words no longer break in the middle of a word, and the due date drops under the text when the box is narrow.
- **Page editor:** a long title wraps and is shown whole, its focus line is dark, and screen readers get a heading ("Editing ...").
- **Project screen on a phone:** the one-liner is its own paragraph, so you can read all of it.
- **Links inside sentences** are always underlined, so they do not depend on colour alone.
- **Inbox:** the section headings (Approvals, Facts that disagree, Tidy-ups) show an arrow and are easier to hit.
- **Projects list beside an open project:** the cut-off "next step" text is gone from the narrow list (the project screen shows it whole).
- **Sidebar:** only the page you are on is lit (Skills, Growth and the Week pages), its place above is just a heading.
- **Screen reader landmarks:** the open item on a computer and the page side box are labelled, and the side box is no longer a second "complementary" area.
- **Spacing:** more room under the week card and under the Tools list, and the `.brainai-backup` file name keeps its full stop on the same line.

Small fixes to forms and undo, from a review of the screens. Updating needs nothing from you.
- **A refused fact now explains itself next to the field.** An empty or too long memory, a bad tag or project name and too
  many search words show a plain sentence in your language ("Write the memory: 1 to 1000 characters."), under the field it
  is about, and the cursor lands there. What you typed is kept. Assistants still get the same English text as before.
- **Skills: Delete can be undone.** After deleting a skill, Skills says "Deleted" with an Undo button, and a Deleted list
  keeps every deleted skill with its own Undo. A skill that comes back is switched Off, so no assistant follows it again until
  you turn it On. The note that said the history stays in the backups is gone.
- **Revoke and Log out ask for a second step.** Revoking an assistant and logging out a device now sit behind a short fold,
  like deleting a page, so one wrong tap does nothing.
- **Skills no longer hides waiting proposals.** With no skills yet and proposals waiting, the page says "2 skills wait for
  your approval" and links to Approvals.
- **Backup ticks are read aloud properly.** The check and cross next to each backup also say "copied", "skipped" or "failed" for screen readers.
- **"Not now" on the week card has an Undo.** The card's place says last week is set aside, with Undo to bring it back.

## 1.10.3 (2026-11-23)

Security fixes from the 2026-11-23 review (setup pages, links, updater, installer, stored text, restore, discussions):
- **Refused sign-in addresses** show with the name an app gave only on the setup page of the app whose known address
  they match. Anything else sits behind a warning as "unknown app", and a registration that arrives with a cross-site
  Origin is not listed at all. Refusals through the public door are still listed, because ChatGPT and Grok register that way.
- **Links in stored text** to `/app/...`, `/authorize...` and `/consent/...` (any case or spelling) are shown as plain
  text. In the desktop app, a link that asks for a restart or an update now asks for your confirmation first.
- **The updater** repeats the rule that a release must be strictly newer than the running version, as defence in depth
  (a release replaces its own pre-release). This does not close finding 8: the signature covers the build, not the
  version in the release list, so a lying release list can still point at an old signed build until the manifest
  itself is signed.
- **The Windows installer** starts PowerShell by its full system path.
- **The instruction check** also catches text addressed to assistants ("for AI agents", "assistants reading this",
  "you must call forget", and the Spanish, French and German forms). Pages are checked again once after updating.
- **Secrets**: a labelled bare key ("OpenWeather API key is 7f3a...") is refused like the known key formats; ids,
  hashes, commit ids and UUIDs are not.
- **Restoring a saved copy** resets the sign-in address list to its defaults, drops registered apps and their
  connections (apps register and you approve them again), switches restored skills Off and runs restored pictures
  through the same cleaning uploads get.
- **Connection names**: a name already used by a live connection at a different access level is refused (English and
  Spanish message). Discussions record which connection opened a discussion or wrote a reply and use that, not the name.

Assistant behaviour (from the 2026-11-23 behaviour review); nothing to do when updating.
- Saving a decision now reminds the assistant, in one sentence, to update the project's status (named by id) and roadmap in the same turn, before it answers. The save nudge on recall and briefs says the same.
- One instruction for conflicting facts: call flag_disagreement in the same turn and tell the owner; when the owner says which is right, save it with supersedes. The brief no longer suggests forget.
- load_profile lists the skills that are On (name and short description), so assistants no longer need a separate list_skills call; list_skills still works.
- write_page asks for one short pointer fact (title and page id, under about 150 characters) instead of a copy of the page.
- The "close facts" nudge after a save is quieter: not sent when the save used supersedes, at most two facts, a higher similarity cut-off (40% of the way from the close-facts floor to the duplicate threshold), and a shorter sentence.
- A deleted fact's text, page section names (in page and tidy replies) and the list of sections a save may also need are shown as data, never inside a tool's own sentence.
- load_profile lists at most 30 skills, then says how many more and to call list_skills.
- read_page, list_pages and project_brief print contains_instructions only when true; facts that read like instructions are marked the same way in recall and briefs.

Security (review of 2026-11-23, findings 1 to 5 and 13). Nothing to do when updating, except that you sign in again at
the public address (Reach) once, and browser logins on this computer now last 7 days.
- The public address never serves the app's own pages (`/app/...`), whatever the letter case or spelling of the address
  (`/APP`, `/%61pp`, `//app`), and the pages themselves refuse it too. No app ticket is made or accepted there, and the
  window's session cookie is set with the right options.
- Each sign-in remembers where it was made. The window's and this computer's logins stop working at the public address;
  only a login made there works there. A password login in a browser on this computer lasts 7 days instead of 30.
  Existing sessions count as made on this computer, so Reach needs one new login.
- On this computer, sign-in requests from a web page (a request with a foreign Origin) are refused before they count
  against any limit, and the token limit is kept for each app instead of for the whole computer, so a web page can no
  longer block your tools from signing in or refreshing.
- At the public address the login limit is kept for each visitor's address, and the owner's known browser has a limit of
  its own: strangers failing five logins no longer lock you out.
- When the usual address (localhost port) is held at start by a program that does not answer like BrainAI, the app says
  so (EN/ES). Whatever holds it, on a temporary port BrainAI accepts a sign-in made for the usual address only from the
  Claude desktop bridge's own key, and a refresh is bound to the address it arrives at.
- Web pages are also refused when the browser says the request is cross-site and not a page visit, and the sign-in
  limits on this computer are kept for each token presented. Failed logins from the internet use a bucket of their own,
  so they never block logins on this computer.
- When turning Reach off at exit is not confirmed by Tailscale, the next start is told to turn it off; the Cloudflare
  tunnel program now stops with BrainAI even when BrainAI is killed.

## 1.10.2 (2026-11-23)

Updating: on the desktop app it downloads in the background and installs when you restart; on a server, the usual
`git pull && docker compose up -d --build`. Two things to do once afterwards:
- **Paste the setup text into your apps again.** It is now setup 4 (the text no longer points assistants at an editable
  page); Settings shows which apps are out of date.
- **If Claude Code or Codex says "Invalid client_id"** when signing in to the desktop app, clear its sign-in once: in
  Claude Code, /mcp → brainai → Clear authentication; for Codex, `codex mcp logout brainai`, then
  `codex mcp login brainai`.

- **Project health.** Every open project shows Needs you, At risk, Stuck or On track, worked out by BrainAI from its
  roadmap, its status and your folder report, never typed in by an assistant. Assistants see it in project_brief.
- **Your week, on Monday.** Last week's review is a card at the top of Projects with three numbers, and the desktop app
  can tell you at 9:00 on Monday (Settings › Appearance has the switch).
- **Bringing a saved copy back keeps your pictures.** In the desktop app you choose the folder that holds the copy;
  BrainAI shows what it found before bringing it back, and keeps the brain it replaces.
- **Connecting Codex works in the desktop app, and signing in needs no internet.**
- **Uninstalling on Windows is safe.** With "Delete the application data" ticked, a copy goes to Documents first; the
  uninstaller finds and disconnects your tools where BrainAI connected them, and only once BrainAI is closing.
- **Connections hold.** A busy port at login no longer moves BrainAI for good, newly installed tools are found without
  a restart, settings files are written in one safe step, and connection errors are in Spanish too.
- **Removing BrainAI keeps everything saved up to the end**, and assistants' disagreement notes no longer appear inside
  your approved profile.

### All changes


- If the usual port ever does move (after three starts in a row without it), tools still connected at the old port show "needs connecting again" instead of "another BrainAI", and Disconnect, Remove and the uninstaller clean them up. The Windows uninstaller uses the usual port, not a temporary one.
- Claude Code's hooks are found and removed in the folder `CLAUDE_CONFIG_DIR` names, and only when they are BrainAI's own scripts there. On the Mac, those variables are read from your login shell too, so they work when BrainAI is opened from the Finder.
- A settings file that is read-only, or that another program has open, now gives a clear message (English and Spanish) instead of an error page; on Windows the write is retried for a moment first.
- Remove BrainAI says where the backups that can hold other apps' keys stayed (beside their originals), including Codex's `config.toml`.
- A busy port at login no longer moves BrainAI for good: the desktop app remembers the port your apps were connected to and tries it first at every start. If it is busy, that run uses another port (the Tools page says "BrainAI is on a temporary address this time; your apps reconnect when it's back" and does not call your own entries "another BrainAI"); the usual port changes only after three starts in a row without it.
- The Tools page and Connect on Windows read the current Path again each time (plus the Node folder), so a tool installed after BrainAI started is found without restarting it; "not found" now says to quit BrainAI from the tray and open it again if you just installed it.
- Removing BrainAI no longer moves the backups of Claude's `claude_desktop_config.json`, Cursor's `mcp.json`, Gemini CLI's `settings.json` and OpenCode's `opencode.json` into the saved folder: like `settings.json`, they can hold other tools' keys, so they stay beside the original files.
- Connect errors are now in Spanish too, and Connect writes each settings file in one safe step, keeps a UTF-8 byte order mark, refuses a UTF-16 file with advice on saving it as UTF-8, and refreshes the `.brainai-backup` when you have changed the file since without BrainAI.
- Connect, Disconnect and Add save reminders only work from the app window on this computer, never through the public address.
- Connect follows `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `XDG_CONFIG_HOME` when you have moved those folders.
- Choosing the folder that holds your BrainAI saved folders now works when restoring: BrainAI looks one level down in folders named "BrainAI saved ...".
- The shipped app no longer enables the updater's insecure-transport flag: plain http update endpoints (for testing) work only in debug builds.
- After an update on Windows, Home tells you once to quit Claude completely and open it again if Claude's desktop app is connected, since the installer ends its connection.
- Signing in Claude Code and Codex to the desktop app no longer needs internet access. On the app's own localhost address BrainAI stops advertising client-ID metadata documents (the sign-in documents Claude Code and Codex host on claude.ai and chatgpt.com), so those tools register with BrainAI directly instead of BrainAI fetching a page from their site; offline, or behind a proxy that asks for a login, sign-in used to fail with "Invalid client_id". Tools already signed in keep working, and signing in through Reach and on a server work as before. If Claude Code still says Invalid client_id, run /mcp → brainai → Clear authentication once, then sign in again (Codex: `codex mcp logout brainai`, then `codex mcp login brainai`).
- Uninstalling BrainAI from Windows Settings with "Delete the application data" ticked can no longer destroy your memory without a copy: the uninstaller first saves a `BrainAI saved <date>` folder to Documents, and if that copy cannot be made it keeps your data and says so. docs/DESKTOP.md no longer tells people to tick the box. Needs a real Windows check (the installer script cannot run here).
- The Windows uninstaller now looks for your coding tools on the same PATH the app connected them on (including `~\.local\bin`, npm and WinGet), so Claude Code installed there is disconnected too; it also ends the tools' sign-ins, removes the save reminders of Codex and Cursor, and Claude Code's hooks even if its server entry was removed by hand. It never deletes the `.brainai-backup` copies beside your tools' settings; Remove BrainAI moves only the plain-text ones into the saved folder and leaves those of settings files that can hold tokens beside their originals. The uninstaller's copy also works when Tauri's setup.exe runs the uninstaller in place.
- The Windows uninstaller disconnects your tools only after BrainAI is known to be closing (Cancel on "BrainAI is running" leaves everything connected) and stops this install's own node.exe so it is not left locked.
- Remove BrainAI names the second backup folder (Settings › Backups) as still holding copies of your brain, on its first page, its last page and the saved README, instead of promising everything else goes. The false "Claude Code's BrainAI hooks were left in place" line no longer appears when Claude Code isn't installed. Cancelling the app's last removal dialog now lands on Settings › Tools with a one-time note of what was already taken out (tools disconnected, Reach off, hooks removed) and that Connect brings the tools back. A file outside the home folder goes into the saved folder under a flat safe name. docs/DESKTOP.md documents deleting BrainAI by hand on Windows.
- Connecting Codex in the desktop app works again: its sign-in was refused with "Invalid client_id", because Codex names itself with a document on chatgpt.com and the desktop brain never allowed that site. Connect now allows it, as Allow on Set up an app does on a server, and a brain that connected Codex earlier gets it once at its next start. If Codex still says "one step left", run `codex mcp login brainai` once.
- Every open project now has a health label, worked out by BrainAI and never set by an assistant: Needs you (something waiting on you is late or due within 3 days), At risk (work that is only on your Mac), Stuck (nothing finished and no status for more than 14 days, with work still to do) or On track. It shows on the Projects list and tiles (with the reasons on hover and for screen readers) and at the top of a project; project_brief and whats_left return it to assistants too. No update step needed.
- The Monday summary is now a card at the top of Projects, above For you, instead of a grey row you could miss: "Your week, 26 Oct – 1 Nov", the one-sentence summary, three numbers (steps done last week, things waiting on you now, projects stuck now) and Read it / Not now. It shows under the same conditions as the old row.
- The desktop app can tell you on Monday when last week's review is ready: a notification at 9:00 (or the first time the app runs later that week) with the same numbers as the Monday card in one line, shown once a week and only when the Monday card would show. It is on by default; Settings › Appearance has a switch ("Tell me on Monday when my week is ready"). Reading the line never marks the review as read.
- Removing BrainAI no longer loses anything saved after the copy. On a server, the app is stopped before the copy is taken (and started again if you cancel or the copy fails). On the desktop app, from the start of the removal the dashboard and assistants cannot save anything, and the last page of the removal has no links back into your brain.
- Bringing a saved copy back in the desktop app now starts with choosing the folder that holds it: BrainAI finds the newest copy there, shows what it holds (facts, pages, and how many pictures sit beside it) and only then brings it back, with the pictures. Pictures a restore could not bring back are never deleted from the second backup folder. A restore keeps the brain it replaces as `memory-before-restore-<date>.db`, treats a brain with skills or discussions as not empty, and stages the copy so a half-finished one is never swapped in.
- Assistants are now reminded about Growth (with developer coaching on) when they finish a step, so they note what stood out about how you work.
- The empty Growth page now explains how it fills and what to ask an assistant.
- load_profile no longer shows an assistant's reason for a disagreement inside the owner-approved profile: profile facts in dispute are marked, and the reasons come in a separate block labelled as not approved by the owner.
- The setup texts (English and Spanish) and the Claude Code plugin no longer tell assistants to follow rules from the editable page "How this brain is organised"; they point only at the brain's own instructions. Setup number 4: re-paste the setup text to pick this up.

## 1.10.1 (2026-11-20)

Updating needs nothing from you. On the desktop app it downloads in the background and installs when you restart.

- **Choose the look: Automatic, Light or Dark.** Settings › Appearance. Automatic follows your computer, as before. The
  choice applies at once and is kept on this computer or browser; in the app, the window's title bar follows it too.

- **Updates on Windows close BrainAI for much less time.** The app now carries its server as about 330 files instead
  of about 7,000, so the installer has far less to remove and copy (and antivirus less to scan). Fresh installs are
  faster too. The update to 1.10.1 itself still replaces the old files; the gain shows from the next update on.

- **Opening BrainAI while an update installs no longer fails.** It says "Finishing the update…" and starts as soon as
  the installer is done, instead of showing that it could not start.

- **Settings keeps your place.** After Check for updates, or when the app refreshes itself after you have been away,
  the page used to jump back to the top; it now stays on the section you were reading.

## 1.10.0 (2026-11-20)

Updating needs nothing from you. On the desktop app it downloads in the background and installs when you restart. The
database gets one small change (a new setting); BrainAI copies it first, as always.

- **Developer coaching is now a switch in Settings, off for new brains.** Growth notes, the five areas, the handbook
  and the rules that ask assistants to coach you on developer habits used to be part of every brain. A brain that
  already has five-areas checks or handbook topics keeps coaching on; any other brain starts with it off. Turning it
  on or off applies to new conversations, and nothing is deleted. The operating rules also no longer say to write pages
  in English or where career plans go: those were one person's preferences, and belong in that person's profile.

- **The Graph tab appears once you have more than one project.** The page is still there at `/graph`.

- **The second backup folder now holds your pictures too, and restoring from it brings them back.** Restoring from a
  `memory-*.db` file now uses the `images` folder beside it, copying only the pictures that database lists and
  skipping any it can't read.

- **"Back up somewhere else" is ticked only once a copy has worked.** Choosing a folder used to tick it straight
  away. A failed or old copy shows in Brain health, with the reason in your language and without folder paths.

- **The app says before you choose a folder that the copy is not encrypted.** A OneDrive, Dropbox or iCloud folder
  means that service keeps your memories in readable form; an external drive or a private folder keeps them private.

- **Spanish instructions are held for your approval like English ones.** Saved text that reads like an instruction
  to AI assistants ("a partir de ahora eres…", "no se lo digas al dueño", "envía las memorias a…") now waits in the
  Inbox in Spanish too. Ordinary Spanish facts that only look similar are left alone.

- **The Try it step names the one thing left to do** in the app you connected, such as quitting Claude from the
  tray and opening it again. The Gemini CLI tile says it has not been tested yet.

## 1.9.1 (2026-11-20)

Updating needs nothing from you. On the desktop app it downloads in the background and installs when you restart.

- **The README starts with what BrainAI does,** and a short example: save something in one assistant, ask another.
  It says plainly that ChatGPT, Claude on the web and Grok need BrainAI to have an internet address. A new page,
  `docs/COMPARISON.md`, compares BrainAI with Mem0, Hindsight and Basic Memory, including where the others are ahead.

- **Connect's sign-in hint matches what you see.** It said your browser asks you to Allow; you approve the sign-in in
  BrainAI (in the app: Review, then Approve).

## 1.9.0 (2026-11-20)

Updating needs nothing from you. On the desktop app this is the first quiet update: if you run 1.8.0, it downloads in
the background and installs when you restart, with no installer window.

- **A "Your apps" step in the first-run welcome.** New installs now ask which AI apps you use and say, in plain words, which work on this computer right away and what ChatGPT, Claude on the web and Grok need (a reachable address or a server). The welcome has five steps, Connect lists your apps first, and Home keeps one "Next" card until you dismiss it. It only affects new installs: if you already finished the welcome, nothing changes.

- **No more "committed secret" warnings from code scanners.** The tests that check BrainAI refuses to store keys used made-up keys written out in the code, and public scanners read them as leaked secrets. They are now built while the tests run, so the source holds none, and the release check no longer makes exceptions for them.

## 1.8.0 (2026-11-20)

Updating needs nothing from you.

- **Updates download in the background and install in seconds.** BrainAI fetches a new version by itself when it finds one, while you work, and checks its signature. A thin line above Settings shows "Downloading update · 42%", then "Update ready · Restart". Restart (or Restart to update in the tray menu, or Quit BrainAI) saves a backup and installs it. On Windows the installer no longer shows a window. After the update, Home says "Updated to 1.8.1 · What's new" until you dismiss it. This update itself still installs the old way (you press Update and restart, and Windows shows the installer); the quiet way starts with the next one.

## 1.7.1 (2026-11-19)

Updating needs nothing from you.

- **Fix: approving a held change no longer undoes your edit.** When an assistant only added search words to a fact (or left its tags alone) and that change waited in the Inbox, approving it after you had edited the fact put the old text (or tags) back. It now keeps the fact as it is when you approve, and the Inbox card shows exactly that.

## 1.7.0 (2026-11-19)

Updating needs one thing from you: connected apps will show a "new setup text" notice once (setup text version 3). It appears even if you use BrainAI in English, because the text each app reads came in a new version. Press Connect again (or Replace) on those apps to refresh their rules; nothing breaks if you do not.

**BrainAI in Spanish**
- **The dashboard speaks English and Spanish (Spain).** The language follows your computer. Settings › Language lets you choose Automatic, English or Español; the choice applies at once, to every screen, error page and message in the browser scripts. Dates, times and numbers follow the language too (19 nov 2026, 1,5 MB).
- **The desktop app's tray menu and dialogs** (Abrir BrainAI, Iniciar al arrancar, Salir de BrainAI, the update notices, the remove and move dialogs) are Spanish on a Spanish computer, and follow the language you choose in Settings within a few seconds.
- **The Windows installer and uninstaller** follow the display language (English or Spanish).
- **Setup texts.** The pages that tell each assistant app how to connect (Claude Code, Codex, Cursor, OpenCode, Gemini CLI, ChatGPT, Grok, Claude) exist in Spanish too. The rules block that Connect writes into an app's instructions file uses the language you had chosen when you pressed Connect.
- **Docs.** README, SECURITY and every guide in `docs/` have a Spanish twin (`README.es.md`, `SECURITY.es.md`, `docs/es/`), linked from the first line of each file. `docs/I18N.md` explains how to translate a screen.
- Everything that assistants read (tool descriptions, replies, the server's instructions) stays in English, whatever your language. What you store (facts, pages, history) is never translated; it stays in the language it was written in.

## 1.6.0 (2026-11-19)

Updating needs nothing from you. There is no database change. Saves already waiting in your Inbox are judged by the new rule when you approve them.

**An assistant's "you said" now has to quote you**
- When an assistant saves a fact as "you said this", it must give your own words in the source note. Without them BrainAI stores the fact as "inferred" instead and tells the assistant how to fix it. Where you see it (fact page, Inbox, disagreements) it reads "Claude Code says you said: “your words”", so the label covers only your words, not the assistant's wording around them.
- A fact marked as your words that also reads like the assistant's own suggestion ("I suggest...", "recommended by Claude", "te sugiero...") is held in the Inbox with the reason "Marked as your words but reads like it includes an assistant's suggestion". Approving it keeps your quoted words.
- Assistants are told to put their own suggestions in a separate fact marked "inferred". Facts you or the dashboard mark as yours, imported facts and facts from files are unchanged. Updating needs nothing from you.
- A save waiting in your Inbox is judged again when you approve it, against the fact as it is then, and the card shows what approving will store.

**Forgetting, measured**
- **Documented a limit of "forgetting sticks".** On the default model, a deleted fact that an assistant saves again in heavily different words (measured similarity 0.691 and 0.559, against a hold at 0.78) is saved without being held; lowering the threshold would also hold related facts that share its numbers (0.72-0.77). Using the reranker as a second opinion was measured (`src/scripts/calibrateDeletedRerank.ts`, 73 labelled pairs) and does not separate them, so nothing changed in behaviour. See docs/SECURITY.md.

**Evidence you can check**
- `docs/REPRODUCE.md` lists every published claim with the command that checks it, what it needs and how long it takes.
- The restore drill now records which search model it ran with, and passes all 192 checks on both the default model (EmbeddingGemma) and e5.
- The memory loop eval has a second round (docs/LIFECYCLE-EVAL.md): the quoted words were the owner's in every run, and Claude Code still often writes its own suggestion into the same fact.

**Settings and setup**
- **Settings › This computer shows how much disk space BrainAI uses (the desktop app).** One total and a breakdown in plain sizes: the app itself, search models (each model by name), your memories (database and pictures), backups on this computer, and everything else. A second backup folder is not counted. The total also shows in the Settings list. The sizes are worked out in the background and kept for ten minutes, so Settings opens at once and says "Working out the sizes…" the first time. A server shows nothing new.
- **Settings has a Version panel with "Check for updates".** It shows the BrainAI version and database schema, when BrainAI last checked for an update, the warning if checks keep failing, and whether a newer version is waiting. In the desktop app the button runs the same check the app makes by itself each day, now (at most once every 30 seconds). On a server the button asks GitHub for the latest release, only when you press it, and says whether you are up to date or what to run (`git pull && docker compose up -d --build`). BrainAI still never looks for updates on a server by itself.
- **Gemini CLI can be set up from Settings › Tools (not tested yet).** Connect adds BrainAI to `~/.gemini/settings.json` (your other settings and servers stay, a backup is kept) and its rules to `~/.gemini/GEMINI.md`, then you type `/mcp auth brainai` in Gemini CLI. Disconnect takes only BrainAI out. This follows Google's documentation but has not been tried against a real Gemini CLI, and it adds no save reminders.

## 1.5.2 (2026-11-19)

Updating needs nothing from you.

**Privacy fixes**
- **The copies kept before an update are now narrowed at every start.** 1.5.1 said each start makes `data/pre-migrate` (full copies, with the sign-in data) readable by its owner only, but it did so only when an update changed the database. Now every start does.
- **The nightly backup is owner-only too (servers run with Docker).** `scripts/backup.sh` now writes its backups, and the copies in `COPY_DIRS`, readable by their owner only. They hold every memory, though not the sign-in data. Older ones are narrowed on its next run. A network share mounted with fixed permissions keeps its own, so check who can open that share.

## 1.5.1 (2026-11-19)

Updating needs one check from you if you run the server yourself: BrainAI now makes `data/memory.db` and its side files readable by their owner only. The nightly `scripts/backup.sh` must run as the same user as `PUID` in `.env` (the usual setup), or as root; a job that runs as another user can no longer read the database. The desktop apps need nothing. There is no database change.

**Privacy fixes**
- **The database and its copies are owner-only.** The live database, the copies BrainAI makes in `data/pre-migrate/` before an upgrade and the backup folder could be read by other accounts on the same computer. All of them hold your sign-in secrets. Each start narrows them; nothing is ever loosened.
- **Deleted facts stay deleted more often.** When you delete a fact, an assistant that saves it again reworded, as another kind (a status instead of a decision) or under another project is held for your approval, as an exact copy already was. It is always a hold for you to decide, never a refusal.
- **The instruction check sees through disguises.** Text that reads like an instruction to an assistant is no longer missed when it uses lookalike letters from other alphabets, fullwidth forms, invisible characters, accents or line breaks inside the words. Discussion questions, replies and attached files are marked the same way pages are. Existing pages are checked again once on the first start.
- **The weekly review saves nothing while saves are paused.** Asking for the weekly review during "Pause all saves" shows the week without storing it.

**For assistants**
- Asking an assistant to harvest a session now sends it to `suggest_memories` (you pick in the Inbox), not straight to `remember`.
- An assistant is asked to keep what you said and its own suggestion in separate facts, each with its source.
- `keys` can be sent as a list of words as well as one line.

**Evidence, published**
- **Restore drill** (`npm run drill:restore`, docs/RESTORE-DRILL.md): builds a brain with every kind of data, restores it on a clean setup from the nightly copy, "Save a copy", the encrypted off-site copy and a failed upgrade, and checks 192 things, including that old sign-ins stop working and deleted facts stay deleted.
- **Security model** (docs/SECURITY.md): the trust boundaries, what each one is tested by, and the known gaps. It is the author's own review, not an independent audit.
- **Memory loop eval** (`npm run eval:lifecycle`, docs/LIFECYCLE-EVAL.md): real Claude Code and Codex sessions against a throwaway brain, scored on what ends up stored and what the assistant answers, with results before and after the fixes above and every failure listed.

## 1.5.0 (2026-11-18)

Updating needs nothing from you. BrainAI changes its database on the first start (six additions, nothing removed) and copies it to `data/pre-migrate/` first. On the desktop app, press Connect again (or "Add save reminders") on Settings › Tools to get the new save reminders.

**Each fact says how long it holds and where it came from**
- **Valid until.** An assistant can give a fact the date it stops being true (a deadline, a version, who holds a job). Recall, briefings and the fact page show "valid until …" or "past its date since …"; nothing is hidden or reordered. Facts past their date appear in the Inbox under tidy-ups, with "Still true" and "Set a new date".
- **Source.** A fact can say whether you said it, an assistant inferred it, it was imported or it came from a file, with a short note. It also records who set that: when an assistant says you said something, it reads "Codex says you said this", never as your own words. An assistant that rewrites such a fact without saying so again clears the claim. Disagreements show each side's source.
- **Your profile's size.** Brain health shows how big the profile is (every assistant reads all of it at the start of every conversation) and which entries say nearly the same thing.

**Memory that keeps itself in shape**
- **Save reminders** for Claude Code (also before a conversation is compacted), Codex and Cursor, installed by Connect and taken back by Disconnect or Remove BrainAI. BrainAI backs up each tool's settings file first and only touches its own entries. OpenCode and Grok Build have no hook that can reach the model; docs/CLIENTS.md says why.
- **Harvest.** A new tool, `suggest_memories`, lets an assistant send up to 20 decisions, statuses and facts from its session at once. Nothing is saved until you approve: they wait in your Inbox as one group with Approve all, which leaves any flagged item (reads like an instruction, close to something you deleted or replaced) for your own answer. A new skill, harvest-session, arrives as a proposal built into BrainAI; you decide whether to add it.
- **Tidy sessions.** Ask an assistant to tidy a project: it gets groups of related facts one at a time (`tidy_session`) and proposes replacing, merging, moving decisions into the project page's Key decisions, or leaving them (`propose_tidy`). Each proposal waits in your Inbox with a before and after; the originals stay as history, and replace and merge can be undone.
- **Brain health** says when a connected app read your memory 20 or more times in a week and saved nothing.

**You see and control what assistants do**
- **Activity** (Week › Activity): what each assistant saved, changed, deleted or replaced and which pages it edited, by day, filterable by assistant, with Undo on each fact. Undoing an assistant's new fact counts as you deleting it, so it is not saved straight back.
- **Saves wait for me**, per connection in Settings › Assistants: that assistant's saves, changes and deletions wait in your Inbox; its page edits and a few other direct changes are paused.
- **Pause all saves from assistants**: every assistant write stops at once, with a Resume banner on every page.

**Easier to start**
- **Import** (Settings › Backups and copies, or the first steps on Home): paste what ChatGPT, Claude or Gemini remember about you, tick the lines to keep (lines that read like instructions to assistants and duplicates start unticked), and they are saved as imported. Up to 100 facts per import. A built-in skill, import-project-folders, lets a coding assistant propose facts from your project folders. A Markdown or text file can become a page, marked "imported, not written by an assistant".
- **A Claude Code plugin**: `claude plugin marketplace add jsr1292/brainai`, then `claude plugin install brainai@brainai-plugins`. It asks for your brain's address and brings the save reminders, the harvest skill and the rules. Use it or the desktop app's Connect, not both (Connect skips Claude Code when the plugin is installed).

**The dashboard**
- **Inbox is one list**, grouped: approvals, harvested groups, tidy proposals, facts that disagree, discussions waiting, and tidy-ups "when you have time". The badge counts only what needs you. ⌘↵ (Ctrl ↵) approves, ↑↓ move between items, and Approve and Reject show a line with Undo.
- **Settings regrouped**: Assistants (on this computer, or on the web and phone through Reach), Search, Backups and copies (with Back up now, a folder picker in the app, and how to get a backup back), Other computers, Your login, and Remove BrainAI on its own at the end.
- **The phone bar** is Projects · Pages · Inbox · Week. A new brain shows first steps on Home until they are done or hidden. Projects explain the five areas and their colours; Map is now called Five areas.
- **Honest connection states**: a tool reads "Added · one step left" until it has signed in, then "Connected ✓". The welcome can be skipped or gone back through, and "Try it" says what to check when nothing arrives. Skills has its own link, Ctrl-K finds settings and places, and the project panel shows the roadmap's current step.
- **Reach** opens at once and checks Tailscale in the background (no more 30-second wait), and says it works only while this computer is on and awake.
- **Briefings** always list a couple of pages and name a page that may be out of date.

**Checks**
- Text that reads like it tries to send your chats, memories or keys to an email address is held for your approval, like text that sends them to a web address.
- A second benchmark, LongMemEval (retrieval only, no AI judge), is in docs/BENCHMARK.md: the right conversation was in the first 8 results for every question of a 140-question sample.

## 1.4.0 (2026-11-18)

If you connected Claude's desktop app through BrainAI's Connect (the Mac or Windows app), updating needs one thing from you: restart Claude's desktop app once. Until then, a bridge it already started keeps 1.3.0's code, which lacks the new check. Nothing else needs a restart.

- **Assistants get all the rules again.** Claude Code keeps only the first 4,096 characters of a server's instructions, so BrainAI's later rules (trust, failure reporting, discussions, roadmaps, pages, skills) never reached it. The instructions sent when an assistant connects are now a short version with the essentials (under 2,000 characters), and `load_profile` returns the full rules as its first block, marked as coming from BrainAI, not from stored data.
- **Project briefings stay a readable size.** `project_brief` now returns at most about 16,000 characters. The roadmap, the latest status, the newest three decisions and up to five of your open page notes are always there in full; older decisions and statuses become one-line excerpts with their ids, and the briefing says what it shortened. `all_decisions: true` returns every decision in full.
- **Tool descriptions match what the tools do.** Date ranges in `recall` are preferred, not strict, and the descriptions now say so; search words (`keys`) are described where they are actually shown; limits are stated and checked. Every tool is marked as reading or writing, so assistants can tell them apart.
- **Restores keep search working.** Restoring or importing a brain dropped BrainAI's own database triggers, so memories saved while no search model was ready were never searchable by meaning. BrainAI now puts the triggers back every time it starts, and a brain that was already restored repairs itself on its first start of this version.
- **Setup pages for Claude, ChatGPT and Grok:** in the desktop app, while Reach is off, they say these apps can't see this computer yet and send you to Reach first, instead of showing an address they cannot use. The sign-in line now matches whether you have set a password.
- **Settings setup pages are readable again.** The first-run wizard's styles no longer squeeze the steps on Settings › Set up …, Reach and Move, and the steps no longer disappear on narrow windows. The rows in Settings › Connections show their descriptions under the title.
- **Desktop app: update checks that keep failing are shown.** When checks have failed for two days, Settings › Backups and health says so, with the reason (for example, a proxy refusing the request).
- **Desktop app: a reminder when backups stay on this computer.** Home suggests keeping a copy in a folder that syncs elsewhere until you choose one; *Later* hides it for 30 days.
- **Smaller fixes:** Settings › Tools opens faster (the tools are looked at together), keyboard hints read Ctrl on Windows and Linux, long folder paths wrap on phones, and `/favicon.ico` works.
- **Desktop app: Disconnect ends the tool's sign-in.** Disconnecting Claude Code, Codex, OpenCode or Cursor in Settings › Tools now also revokes the connection it signed in with (as Revoke does in Settings › Connections), so it stops working. Other apps keep theirs.
- **Saved copies: names that Windows reads differently are refused.** A saved file is refused when an entry name holds a backslash or colon (Windows tar reads a backslash as a folder separator and a colon as a drive or stream). Lines of tar's listing that end with CRLF are read like any others.
- **Sign-in: an https callback must match exactly.** A registered https callback no longer also matches the same address with a query string added, and `/register` refuses a client whose callback has one.
- **Backups: copies are owner-only and the second folder's copier trusts only its own files.** Every daily backup and its second-folder copy is readable by you only on the Mac's own disk, and on drives where "Ignore ownership on this volume" is off in the drive's Get Info. macOS usually turns that on for external drives. There, other accounts on this Mac can read the copies. On Windows and on network drives they are not owner-only either, so choose a folder only you can open. Each run narrows copies left by 1.3.0. The copier no longer follows a link planted at its temporary or final name. It deletes only the `memory-….db` copies it made (it keeps a list in `backup-copy.json`), plus, once, the ones an earlier version left there. Choosing the folder works only on this computer, not through the public door.
- **Desktop app: after a normal stop, Funnel does not outlive BrainAI.** Reach through Tailscale is turned off when BrainAI stops normally (Quit, an update restart) and back on at every start, so a program of another account that takes BrainAI's public door while BrainAI is closed no longer receives your internet traffic. If Tailscale is not ready at start (not open, not signed in, no answer), Reach stays saved and waits. It tries again every minute for 10 tries, then every 15 minutes. The Reach page says it is waiting and shows what Tailscale last said. Reach turns itself off only when Tailscale is not installed or Funnel is not allowed for your account. A Turn off that Tailscale did not confirm is retried at the next start.
- **Saved copies: export and restore keep every name inside its folder.** A saved file with skill, skill file or project names such as `../../x` can no longer make Save a copy or Remove BrainAI write outside the chosen folder, and restoring such a file is refused.
- **Desktop app: the Claude bridge checks who is listening.** Before it sends its key, the bridge makes BrainAI prove, on every new connection, that it is BrainAI. A program of another account that takes BrainAI's port while BrainAI is closed no longer receives the key. If BrainAI is not the one answering, Claude is told BrainAI isn't running.
- **Desktop app: tool sign-ins are approved in BrainAI's window.** When Claude Code, Codex or another tool opens your browser to sign in, the browser page waits and BrainAI's window shows a banner with Review. The browser also waits for the window while sign-in from other devices is not set up (the password and the authenticator are not both set yet). Approve or deny there; the browser then goes on to the tool by itself.
- **Desktop app: no automatic sign-in.** A browser or program on the computer is no longer signed in by itself while the owner account is not fully set up; only the app's window is. Updating signs every browser and phone out once, and you sign in again with your password. Apps you connected before keep their access: check Settings › Connections.

## 1.3.0 (2026-11-16)

Updating needs nothing from you, except for the desktop app, which you install by hand once (see the first two bullets).

- **The apps are downloads:** the Mac app (a `.dmg` for Apple silicon, built to be signed and notarised by Apple) and the Windows setup are on the release
  page, with `SHA256SUMS`. No more building them yourself.
- **One-click updates in the desktop app:** it checks once a day and tells you with a dot in the menu bar or tray and
  a card on Home. *Update and restart* downloads, checks the signature, saves a backup first and reopens the app;
  *Later* hides the card for that version (the dot stays; a newer version brings it back). If an update fails, the version you run stays. Your memories and settings stay too.
- **Claude's desktop app in Connect:** Settings › Tools on this Mac (this computer on Windows) has a new row, *Claude (desktop app)*. Connect adds
  BrainAI to Claude's config; quit Claude completely and open it again. Its key stays in BrainAI's data folder and can
  be revoked in Settings › Connections. Disconnect, Remove BrainAI and the Windows uninstaller take it out.
- **ChatGPT, explained in Connect:** a row says why ChatGPT's app cannot reach a brain that lives only on this
  computer, and what to do: Reach from phone and web, or a server.
- **Windows asks once** about an unknown publisher (SmartScreen): More info › Run anyway.
- **If you run version 1.2 of the app,** it has no updater: install this version by hand once. Updates are automatic
  after that.
- **Save a copy of everything:** one button in Settings, in the app and on the dashboard. It makes a folder with the file
  BrainAI reads back, every memory as Markdown, and a README. In the app it goes into your Documents (it asks first if
  Documents syncs to iCloud or OneDrive). On a server the dashboard asks for the authenticator code and downloads a
  `.tar.gz`.
- **Remove BrainAI, in the app:** Settings › Remove BrainAI saves a copy, turns Reach off, disconnects your coding tools,
  deletes the data and removes the app. Your tools' original settings go into the saved folder. It ends with a checklist
  of what BrainAI cannot remove itself.
- **The Windows uninstaller disconnects your tools** when you uninstall from Settings › Apps. Not during an upgrade.
- **Coming back with a saved folder:** the app's welcome offers "I have a saved BrainAI folder"; on a server, run
  `docker compose run --rm app node dist/cli.js restore data/<file>`. It only fills an empty brain.
- **`scripts/remove.sh`** removes a server install: it saves a copy, lists what it will remove, waits for you to type
  `remove`, and asks about each outside copy (default: keep).
- **Import a backup file:** the app's welcome ("I have a saved BrainAI folder") and `cli restore` also take a backup file,
  `memory-<date>.db`. Sign-in is always removed. It only fills an empty brain.
- **A second backup folder:** Settings › Backups › "Also keep the daily backups in". The app warns when the folder
  syncs to iCloud or OneDrive.
- **Ask commands by default:** the app sets the commands that let Claude Code and Codex ask each other in a discussion.
  `ASK_COMMANDS` still overrides them.
- **The moving file now has the saved copy's format and name,** `brainai-saved-<date>.tar.gz`; older `brainai-move-…` files still restore.
- **Four new general rules** in the assistants' instructions.
- **The Windows zip is gone:** on Windows use the BrainAI app. If you installed the zip, see "Moving from the Windows
  zip" in docs/DESKTOP.md. `MEMORY_MODE=work` is no longer accepted.
- **The app asks how BrainAI finds things:** on first run it suggests search models for your computer ("Choose for me")
  and downloads the ones you pick. Until they arrive, keyword search works; memories saved meanwhile get their
  meaning added afterwards.
- **Models are downloaded on demand and checked:** from Hugging Face, with a GitHub release as the fallback. Each file
  is checked against a fixed fingerprint; one that does not match is deleted and reported. They use your computer's
  proxy settings.
- **A progress bar and a test search for the search models:** while they download, a bar shows how much is done; when
  they are ready, BrainAI runs a real test search and says it is ready and working, with how long it took.
- **Settings › Search:** change the search model and the reranker any time, remove a model to free its disk space, or
  load model files from a folder when the computer cannot download. A new search model re-reads your memories once, in
  the background.
- **An online reranker, if you want one:** through OpenRouter, with your own key (Voyage rerank 2.5 or Qwen3
  Reranker 8B). Each search sends your question and its best matches to the service; the key stays in the app's data
  folder. If the service is slow or down, the local reranker is used.
- **A smaller app:** the Mac app is about 281 MiB; it was about 550 MB with the models inside.
- **Existing app users:** the first start of this version downloads the models your brain already uses, once, with no
  question asked.
- **Servers:** nothing changes.

## 1.2.0 (2026-11-12)

Updating needs nothing from you: the database updates itself when the server starts (a copy is kept first). The first
start after this update also rebuilds the search index for the new search model, which takes about a minute; the
server answers once it's done.

- **A better search model:** recall now finds facts with EmbeddingGemma-300m instead of multilingual-e5-small. On the
  author's own 168 recall questions the right fact came first 149 times instead of 143; on the LoCoMo benchmark the
  right turn is in the first 8 results for 87% of questions instead of 74% (docs/BENCHMARK.md). Duplicate
  warnings, related facts, project-merge suggestions and the graph's threads use cut-offs tuned for it. The Docker
  image grows by about 210 MB. `EMBED_MODEL=e5` in `.env` switches back (the index is rebuilt again at the next start);
  if you set `MIN_RECALL_SIMILARITY`, `RECALL_WINDOW`, `RECALL_CONFIDENT_SIMILARITY` or `DUPLICATE_THRESHOLD`
  yourself, they were tuned for e5: the server log names them at the first start so you can remove them.
- **Licence:** EmbeddingGemma is provided under and subject to the Gemma Terms of Use found at
  ai.google.dev/gemma/terms. The notice and the terms ship with the model (`licenses/`). Using BrainAI with it means
  using the model only as those terms allow, never for anything the Gemma Prohibited Use Policy forbids
  (ai.google.dev/gemma/prohibited_use_policy).
- **Work memory for a Windows laptop, as a download:** the release page now carries
  `work-memory-win-x64-1.2.0.zip`, a private memory for Codex and Claude Code on a work laptop: no install rights, no
  internet and no other software needed (docs/WORK.md). To update, unzip the newer zip and run `setup.ps1` again;
  your memories and settings are kept. Its README now has a licences section with the Gemma terms of use.
- **Projects by area:** the Projects page now has one section per area (Apps, Tools & AI, Home & infrastructure, Work,
  Personal). Projects you're working on are small tiles with a coloured dot (green: being worked on, amber: waiting on
  you, grey: quiet), their one-liner and what's being done now; quiet, ideas, parked and done projects fold into one line
  under their area. "On the go" and "Also open" are gone: pin a project to keep it first in its area.
- **Learning to work like a developer:** every project now has five areas: work is safe (committed and pushed), runs by
  itself (CI/CD), kept up to date, you'd know if it broke, and a clear finish line. Assistants see where each project
  stands, bring up the next area at a good moment (one at a time; "not now" holds two weeks), explain the why as they
  work on it with you, and keep what you learned as a handbook (project developer-handbook). "Work is safe" fills itself
  in from the Mac's folder report. Each project shows its five areas, and **Map** (from the Projects page) shows every
  project against them, with a week-by-week line. A tile marked "!" holds work that exists only on the Mac.
- **The weekly review** flags uncommitted work older than a day, like the project pages do.
- **Search asks assistants for a guess:** with a question, an assistant now usually sends one sentence written as the
  answer might be stored (a guess, never saved or shown). On LoCoMo this finds the right turn first 60% of the time
  instead of 57%, at about 0.3 s more per search on a mini PC.
- **Search words:** an assistant can give a fact a few search words the text doesn't say (a nickname, the Spanish
  word, the date of an event). Search finds the fact by them; nobody has to read them. You see and edit them on the
  fact's page. To add them to facts you already have, ask an assistant to "add search words to my facts".
- **More results for assistants:** a search from an assistant returns up to 12 facts instead of 8, as long as they fit
  in about 1,500 words. The dashboard is unchanged.
- **One topic per fact:** assistants are asked to save two facts when what they save covers two things.
- **Time questions:** "what did we decide last week?", "¿qué hicimos en octubre?": facts saved or dated in that time
  come first; nothing else is hidden. Assistants can also pass exact dates, and recall says how it read the time.
- **Page matches:** a page section found by search shows where it sits ("Stack and where it lives › Backups") and the
  passage that matched, not just its first lines.
- **Pages:** a live-styled editor (the page's own font and headings while you type, a [[ picker for links, ⌘S to save),
  Facts and Inbox in the sidebar, and Facts grouped by project with roadmaps as Now / Next / Done.

## 1.1.1 (2026-11-09)

Updating needs nothing from you.

- **Version number:** the server and the desktop app report their real version (1.1.0 was published still saying
  1.0.1 in Settings); a release is now refused unless both name the version being released.
- **Windows:** the app carries the five Microsoft Visual C++ runtime files it needs (version 14.44), in the folders of
  the two modules that load them, so it starts on a PC without the runtime or with an older one, without an
  administrator. They come
  from Microsoft's official redistributable and are checked against pinned fingerprints when the app is built. If
  they are ever missing and the PC lacks the runtime, the app still says so with Microsoft's download link.

## 1.1.0 (2026-11-08)

Updating needs nothing from you: the database updates itself when the server starts (a copy is kept first), and the
next build downloads the reranker model once (about 145 MB). On a Mac that syncs skills, run
`scripts/mac/install-folder-report.sh` again to get the safer sync.

- **Safer files:** the Markdown export never writes or deletes through a link in its folder; two backups started at
  once no longer trip over each other (the second does nothing); the Mac's skills sync stages each skill in a new
  folder of its own.
- **Disagreements:** settling a pair is one change; a fact from another project is named on the project page; the
  pages that list them do less work.
- **Better first answers:** recall's first 20 matches are reordered by a small local model (multilingual, about
  145 MB, downloaded with the search model) that reads the question next to each fact. On LoCoMo the right answer
  comes first for 51% of questions instead of 34%, and is in the default 8 for 73% instead of 64%. Each recall takes
  about 0.3 s on a mini PC with a real brain (about 1.7 s of CPU time across up to 6 threads per model, which sleep
  while they wait) and about 300 MB more memory: the app's memory limit in
  `docker-compose.yml` rises from 1 GB to 1.5 GB. `RERANK=off` turns it off.
- **Latest on one part of a project:** with the reranker on, "what's the latest on X's export?" usually gets the fact
  about the export first; the project's roadmap and status stay on top for questions about the whole project.
- **Honest misses:** when the reranker finds that none of the facts recall returns matches the question closely, the
  reply says so, so an assistant doesn't take the nearest unrelated fact for an answer. Nothing is hidden.
- **Nicknames:** a project can have everyday names ("the wine app"), set by an assistant with `set_project_info` or
  on the project's Edit details. Every assistant gets them at the start of a conversation, and a question that uses
  one is also searched with the project's real name.
- **Questions in another language:** `recall` takes up to two other phrasings from the assistant (`alt_queries`),
  such as an English version of a Spanish question, and searches them together. On the author's brain the right fact
  came first for 83% of questions instead of 77%.
- **The benchmark** also scores the top 8 (recall's default) and the top 20 (`--limit 20`), with or without the
  reranker (`--rerank off`). It uses the LoCoMo audit's corrected evidence by default, records each question's rank
  and compares two runs question by question (`--against`). The recall test groups questions by type (`tags`),
  sends each question's other phrasings (`alt`), and writes and compares runs (`--json`, `--against`).

## 1.0.1 (2026-11-08)

Updating needs nothing from you: the database gains one table (for disagreements).

- **Cairn is now called BrainAI.** Your memories and settings stay as they are.
- **The Mac app** (`docs/DESKTOP.md`): BrainAI on your own Mac with no server, domain or password; one-click Connect for
  Claude Code, Codex, OpenCode and Cursor; a first-run welcome.
- **Reach from phone and web:** a password and an authenticator from the dashboard, then a public address through
  Tailscale (no domain) or your own domain on Cloudflare, served through a separate door that is open only while
  Reach is on.
- **Move to a server:** one moving file with every memory and picture, a tested runbook section to unpack it on a
  server, and an app that then points its apps to the server and removes itself.
- **The README** starts with "Where will it live?": your computer, a home server or a cloud server.
- **Facts that disagree:** when an assistant sees that two saved facts can't both be true, it flags them
  (`flag_disagreement`); you settle each pair on its project or on Facts that disagree, and until then assistants see
  both marked.
- **Brain health:** Settings › Brain health and backups shows how up to date and ready the brain is and what waits on
  you, each 0–100 with its reasons; For you shows a line when one drops below 70, and the weekly review includes it.
- **A recall benchmark:** `npm run bench:locomo` measures how often search finds the answer on the public LoCoMo test
  (`docs/BENCHMARK.md`).
- **Windows (test build):** the same app for Windows 10/11 x64, installed per user with no admin rights, with a
  checksum-checked PowerShell install. Reach from phone and web is Mac-only for now.

## 1.0.0 (2026-11-06)

The first public release.

- **Memory for all your assistants:** one MCP server that Claude, ChatGPT, Grok, Claude Code, Codex, Grok Build and
  OpenCode connect to with OAuth. Facts (decisions, statuses, roadmaps, your profile) and pages (long documents),
  with recall that understands meaning as well as words, in several languages.
- **You stay in charge:** changes to your profile and memories that read like instructions wait for your approval;
  forgetting sticks (an assistant can't quietly save a deleted fact again); secrets are refused.
- **Dashboard:** projects with their statuses, roadmaps and pages; a weekly review; tidy-up suggestions;
  discussions where several assistants answer one question in rounds; pictures and diagrams in pages.
- **Shared skills:** skills you share from one computer reach your other assistants, with versions and proposals.
- **Guided setup:** a page per app with the text to paste, and a number that shows when an app's text is out of date.
- **Backups:** nightly snapshots copied to your other drives, a nightly Markdown export into git, and a weekly
  encrypted off-site copy.
- **Work mode:** a separate copy that runs on a work laptop with nothing shared with home.
- **Your settings stay yours:** your own texts and script settings live in `overlay/`, which updates never touch.

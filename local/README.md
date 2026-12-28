# Local Maya interface

This is the first portable Agent Village slice. A visitor gives Maya a plain-language goal, answers one clarification, reads her plan, then starts a bounded static website build. Sam creates `index.html` and `styles.css` in `local/.workspaces/<project-id>/`. Quinn reviews the site against the brief. AXIOM v4 Adaptive checks the actual files before and after review. The page shows the recorded question, answer, plan, stage starts, file receipt, review, errors, and cancellation. A model review is useful feedback, not proof that the page works for real visitors.

## Start from a fresh clone

You need Node.js 20.12 or newer, a clone of this public repository (no invitation or GitHub login required), and an API key from either OpenAI or Anthropic. An **OpenAI API key** is a credential for the OpenAI developer API; it is separate from a ChatGPT subscription. Provider API calls may be billed to your provider account. A normal project uses four calls (clarification, plan, build, review). If Quinn rejects the site, you may request one bounded Sam revision followed by Quinn's review; a failed revision or re-review can be retried once. The hard maximum is eight calls per project. Each call has a 45-second timeout, a 32,768-byte input cap including instructions, and an 1,800 output-token cap; actual input and provider charges vary. This interface does not make calls until you submit a goal or choose a stage action.

```sh
git clone https://github.com/startupsandcode/agent-village.git
cd agent-village
```

The interface is on `main`. This local single-user workflow needs no GitHub token; publication is a separate explicit action. A clone does not grant access to the restricted hosted `/office` or authorize autonomous missions in other repositories. For Windows, follow the [Windows and local setup guide](../docs/first-user-setup.md).

In a local `zsh` terminal, choose **one** provider and enter the key at a silent prompt. Do not paste it into the browser, chat, a command line argument, a tracked file, or a Git commit:

Alternatively, create a private `.env.local` file at the root of **this clone** with `VILLAGE_PROVIDER=openai` and `OPENAI_API_KEY=your-own-key` (or `VILLAGE_PROVIDER=anthropic` and `ANTHROPIC_API_KEY=your-own-key`). A file in another checkout or in `office/` will not be read. Run `chmod 600 .env.local` before starting the server; startup rejects files readable by other local users. `node local/server.mjs` loads it at startup. Git ignores `.env.local`; keep the file private on your computer and never share it. Already exported shell variables take precedence. The local `/setup` page links to the [Windows setup guide](../docs/first-user-setup.md), this guide, and the separate [hosted office configuration](../office/README.md).

```sh
export VILLAGE_PROVIDER=openai
read -s "OPENAI_API_KEY?OpenAI API key: "
export OPENAI_API_KEY
printf '\n'
node local/server.mjs
```

For Anthropic, use `VILLAGE_PROVIDER=anthropic` and `read -s "ANTHROPIC_API_KEY?Anthropic API key: "` followed by `export ANTHROPIC_API_KEY`. The defaults are [`gpt-6-luna`](https://developers.openai.com/api/docs/models/gpt-6-luna) and `claude-sonnet-5-5`. GPT-6 Luna is not available on the OpenAI API Free tier. If you set `VILLAGE_OPENAI_MODEL=gpt-4.1-mini` in an older setup, remove that setting or change it to `gpt-6-luna` before [January 14, 2027](https://developers.openai.com/api/docs/deprecations). Other available models can still be selected locally via `VILLAGE_OPENAI_MODEL` or `VILLAGE_ANTHROPIC_MODEL`. The key remains in the server process environment and in the terminal session until you unset it or close the terminal. It is not saved by the app. The server listens only on `127.0.0.1:4174`; open <http://127.0.0.1:4174/>. If the key is absent, the page explains the missing variable. After cloning, running the chat needs no GitHub token, npm install, or Vercel deployment.

The website preview is static and has a restrictive Content Security Policy. Sam cannot execute shell commands or choose file paths in this slice. Generated files are ignored by Git and confined to `local/.workspaces/<project-id>/`. The interface records prompts and outputs locally as project state there. Use goals without secrets or sensitive data. A changed artifact loses its review receipt on the next status or artifact request. The local workspace remains trusted same-user disk space; another process with write access can still alter project files. To clear local project history, stop the server and remove the relevant directory under `local/.workspaces/`.

## Your first office and project

1. Open the local page and enter a name in **Name your office**. The name is saved to ignored `local/.workspaces/office-setup.json` and stays on this computer. You may instead set `VILLAGE_OFFICE_NAME='My Village'` in the server shell to fix the name there. Answer the three optional domain questions in the interface; they are saved to ignored `local/.workspaces/domain-profile.json`. New projects snapshot this context and pass it to Maya, Sam, and Quinn. Editing it later does not rewrite prior projects. Do not enter secrets or private customer data. No John account or project record is copied into a fresh clone.
2. Choose OpenAI or Anthropic and enter **your own** key using the silent prompt above. A ChatGPT subscription is not an OpenAI API key. Do not add key values to the repository, a `.env.example`, chat, or browser storage.
3. Open the local office, give Maya a small **static website** goal, answer the question, read the plan, then choose Build. The desks show only recorded current stages. Inspect the event trail, generated files and preview. The build runs structural and non-executable-content checks; Quinn separately reviews the generated content against the plan and the coordinator binds the verdict to both files. This is a bounded static site path, not a general code executor.
4. Once Quinn approves, choose **Prepare reviewed files**. The office displays the standalone project directory. It contains `index.html`, `styles.css`, a receipt-checking test, `package.json`, `.vercelignore`, and a README. It contains no chat history or provider key. In a terminal, change to that displayed directory and run `npm test`. The test checks the exact delivery file set and both file receipts; `.git` and `.vercel` are permitted local metadata and explicitly excluded from Vercel upload. Added files or directories fail the test and another Prepare request. Inspect the site before publishing.
5. **Check my local CLI connections** reads existing `gh` and `vercel` CLI account names with read-only commands. It sends neither the provider key nor chat history to those commands. This is informational and does not grant publishing permission. The separate publish buttons below use server-side publishing credentials.

### Publish from the local interface

The two publish buttons appear after **Prepare reviewed files**. They act only when you press them. The interface never collects publishing tokens. If you want GitHub publication, first create a dedicated **private** repository and a non-default branch in your own account. Initialize it with a harmless `notes.txt`, since a README or other delivery filename would collide. Verify it has no Actions, Pages, webhooks or connected production deployment: a GitHub push can trigger external automation even on a non-default branch. Give the local server `VILLAGE_PUBLISH_GITHUB_TOKEN` through your private `.env.local`; use a fine-grained GitHub token with **Contents: read and write** on only that repository. The button checks the exact owner, repository, branch, privacy, Pages setting, branch `.github` directory and permissions, refuses conflicting delivery files, then commits the six receipt-checked files without force pushing. It cannot inspect external webhooks with a Contents-only token. It preserves unrelated files. A retry with the same files returns the existing commit.

For a Vercel Preview, use a separate **existing static Vercel project** in your own team with its root directory at the project root, an existing ready Production deployment, and Vercel Authentication set to **All Deployments**. Vercel makes a project's first deployment Production even when the request omits the target. Check Deployment Protection Exceptions in Vercel; an exception can make a domain public. Set `VILLAGE_PUBLISH_VERCEL_TOKEN` in the private server environment and scope it to that project where supported. Enter the exact team slug and project name in the interface. The button checks the project, then sends only the reviewed HTML and CSS to Vercel's deployment API. It checks the returned target and reports the deployment ID and observed state. A queued deployment is not a verified working site; use **Check Preview status**. A durable local receipt blocks duplicate submissions, including after a server restart. If Vercel returns a known non-Preview deployment, its ID and target are retained for inspection and retries stay blocked.

These are two separate, explicit writes. Publishing to GitHub does not create a repository, and the direct Vercel upload does not connect a GitHub repository. Verify the team, project, and [deployment protection](https://vercel.com/docs/deployment-protection) before pressing Publish. Automated tests use mocked GitHub and Vercel APIs. An initial live Vercel request was unexpectedly classified as Production and deleted. After an inert protected Production baseline was established in a separate smoke project, one reviewed artifact was submitted to a protected Preview and verified. That prior test does not verify your own publishing targets.

### Hosted private office

The existing Vercel office uses application-level Sign in with Vercel and an invited-email list. A clone must configure its **own** confidential Vercel OAuth app, exact `OFFICE_ALLOWED_ORIGINS`, invited emails, session signing secret, and server-only provider key. See `office/.env.example` for variable names and `office/README.md` for the auth flow. Enter values in your own Vercel project's secret environment settings, never in Git. The new `/api/maya-status` route applies the same session authorization and reports only whether a provider key is present, without returning or validating it.

Hosted Maya runs require explicit activation in the selected deployment. The local engine persists projects in ignored files, which do not survive Vercel function cold starts or redeploys. The hosted code path has an owner-scoped Postgres store, transactional budget claims, a session-bound coordinator, authenticated route, and a small chat. The existing Vercel OAuth `sub` is the owner key. Automated tests use in-memory/fake adapters. Separately, a prior protected Preview completed one bounded live OpenAI project through review using a dedicated database; this does not verify a fresh learner, a new database setup, or live Anthropic access. The current static renderer does not execute model-written code, so a Sandbox is unnecessary for this first hosted artifact type. Broader coding work would need a separately provisioned [Vercel Sandbox](https://vercel.com/docs/sandbox) with strict time, file and network limits. Hosted execution requires an operator allowlist, private database, provider key and explicit activation; a viewer session alone cannot spend. GitHub and Vercel publishing need separate, scoped user authorization and explicit target confirmation. A new paid hosted test needs the owner to configure their own access and provider key in server-only Vercel secrets. No key value is entered by this PR.

The usage panel counts this Village's recorded provider calls and response tokens by project and agent, with a current-month local total. It does not read ChatGPT or Codex subscription quota. Cost estimates use the published [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) and [Claude Sonnet 5.5](https://platform.claude.com/docs/en/about-claude/pricing) standard token rates, with the historical GPT-4.1 mini rate kept for old receipts; provider billing is authoritative. Calls without a usage response stay unreported or pending and may still incur charges. Hosted deployments need the additive `office/hosted/002_usage.sql` migration after `001_projects.sql`; `/api/maya-health` reports `usageReady` separately from the original tables.

The existing Astra Lab worker in `village/` and the hosted Village Office have separate purposes and credentials. This local slice does not run them or submit issues, PRs, or messages. It can commit a reviewed site to a user-selected private branch and submit a Vercel Preview only after the corresponding user button is pressed and the server has a separate publishing credential. The first artifact type is a small landing page; broader coding work needs a separate bounded design and tool permissions.

## Verification

```sh
node --test local/test/*.test.mjs
node --check local/server.mjs
node --check local/engine.mjs
node --check local/providers.mjs
node --check local/artifact.mjs
node --check local/public/app.js
```

Tests use a deterministic fake provider. They do not establish live OpenAI or Anthropic success. A paid live test needs a user-supplied key through the local shell setup above. Inspect `local/.workspaces/<project-id>/state.json` and the generated files for the event trail and artifact. Review messages are marked as model review; browser behavior still deserves a human check before sharing the result.


### Archive saved projects

The **Saved projects** list has Active and Archived views. Open an idle project to archive it, or open an archived project and choose **Restore project**. This preserves its files, review history and usage on this computer. Projects running a provider stage or holding an unresolved publishing receipt must finish or be inspected first. Archiving does not remove an external GitHub branch or Vercel deployment.

## AXIOM v4 Adaptive

The local and hosted static site coordinators use Adaptive by default. Sam can send compact section arrays. For routine reviews, the coordinator extracts every title, section, item and theme from the rendered files and reconstructs both files. Only a byte-for-byte match permits sending that shorter representation. Quinn receives the hero link behavior and section meanings. The complete HTML and CSS remain saved. Style requirements or unknown files trigger a full review payload. Interaction terms keep the actual HTML and a verified theme and palette. The default hero link uses its destination heading to avoid promising an action the static site cannot perform. Single-label revisions can return just the corrected hero text against a verified site. Other revisions keep the complete HTML. This keyword check can miss unusual design requests. Inspect visual design and interaction in a browser before publication. Each release needs a clean Quinn review and a separate static validation of the same bytes. Both the project revision and file digest must match. Rejection allows the existing bounded revision. Preparation and publishing recheck the release decision. Older reviews need the matching digest and an explicit empty findings list.

For explicit prices, an operator must verify exact amounts against an independent current price list and configure the server environment variable `VILLAGE_CONFIRMED_PRICES` as a JSON object such as `{"project-uuid":{"1":["Adult $49","Family $95"]}}`. Use the actual project ID after creation and before build. Key each list by revision (1 for the initial site, 2 for its correction). Approve complete price-bearing text blocks verbatim, including punctuation. The owner's goal or answer must separately contain each amount. Remove revoked or expired confirmations. A missing entry holds a priced site. This scanner targets explicit numeric amounts. Review free-text pricing, billing periods and exceptions manually.

No extra provider calls are needed. The guard verifies structure, receipt integrity and supported price claims. It cannot certify the truth of arbitrary prose. Other high-risk decisions in the issue workflow follow AGENTS.md and still require operator judgment.

# Access control and change reviews for AI agents in Mirabase

In Mirabase, each person and each agent has a role in every Space it can use, and can be limited to one folder to read and one folder to write. An agent in proposal mode cannot directly change a file that another member wrote. It can send the edit as a proposal, and the proposal waits until a reviewer approves it. This page covers who may use an engine, what each member may do in a Space, and how proposals are approved. The console has a page for each: **Members**, **Manage access** on the Spaces page, and **Reviews**. Everything on them is an API call you can make yourself; the calls are listed with each page.

On a self-hosted engine, open the console with `mirabase web` ([the console](sdks.md#the-console)). Members is a page of the self-hosted console; Mirabase Cloud has Team in its place, where people are invited to an account. Space access is in both. Reviews is a page of the self-hosted console; on Mirabase Cloud, proposals are reviewed with an API key ([below](#reviews)).

| Page | Where | What it does |
|---|---|---|
| Members | Self-hosted console, under Account | Lists the people and agents of the engine, adds a person, changes capabilities, removes access |
| Manage access | Spaces page, both editions | Sets each member's role, write mode and folders in one Space |
| Reviews | Self-hosted console, under Space | Lists the file changes in the Space that wait for a decision, shows each as a diff, approves or rejects |

## The model in four terms

- A **principal** is a person or an agent. Every API key belongs to one principal, and a request acts as that principal.
- **Capabilities** say which kinds of operation a principal may use at all: `knowledge:read`, `knowledge:answer`, `knowledge:write`, `knowledge:manage`, `memory:candidate`, `memory:confirm`. A key can hold fewer than its principal, never more.
- A **Space membership** gives a principal a role in one Space: owner, editor or viewer. It can also limit the member to a read folder and a write folder.
- The **write mode** of a membership applies to agents. `direct`: the agent's writes change files at once. `proposal`: when the agent edits a file another member wrote, the change is kept as a proposal until a reviewer decides.

The principal that the root key belongs to is the engine's Owner (role `tenant_admin`). Only the Owner's key reads and changes the list of principals.

## Members

Start the console with the root key (`eval "$(./scripts/self-host.sh client-env)"`, then `mirabase web`) and open **Members**.

Each row is a principal: its ID, whether it is a person or an agent, its capabilities, how many live API keys it has, the Spaces it is a member of, and when it was added. The Owner's row cannot be changed. Agents are listed here; where the console has an Agents page, their row links to it.

| Action | What the console sends |
|---|---|
| Add person | `POST /v2/principals` with `{"kind": "human", "grant_capabilities": [...]}`, then `POST /v2/api-keys` with `actor_id` set to the new principal and `allowed_space_ids` to the Spaces ticked in the form (the current Space by default) |
| Issue key | `POST /v2/api-keys` with `actor_id` and `allowed_space_ids`, as above |
| Change capabilities | `PATCH /v2/principals/{id}` with `grant_capabilities` |
| Remove access | `DELETE /v2/api-keys/{id}` for each live key, `DELETE /v2/spaces/{space_id}/members/{principal_id}` for each membership in a Space the console's key owns |

A key limited to Spaces does not reach a Space you add the member to later: issue a new key, or clear the limit when you create the key. The limit does not make the person a member of a Space; do that in Spaces, **Manage access**.

The console offers only the capabilities its own key holds: you cannot grant what you do not have. A key for a member is offered only the capabilities both the member and the console's key hold. If a member holds a capability the console's key lacks, the engine refuses any change to that member's capabilities, and the form says so instead of saving. A new key is shown once; copy it and send it to the person. A change of capabilities applies to the member's existing keys from their next request.

Removing access revokes the member's keys and removes their memberships in the Spaces the console's key owns: the engine lets only a Space's owner remove a member. Memberships in Spaces the key can see but does not own are named before and after the removal and stay until that Space's owner removes them; memberships in Spaces the key cannot see are not listed and are not removed. Every key and membership is tried even when one is refused; the message afterwards names what remains. Issuing the member a new key later gives back the memberships that remain. The principal stays in the list, without keys: principals cannot be deleted, so the files and memories the member wrote keep their author. Spaces the member owns are not changed.

To take out an agent in one step, send `DELETE /v2/principals/{principal_id}`: it revokes the agent's keys and removes it from every Space. The agent stays in the list with `"removed": true`. `GET /v2/principals/{principal_id}` then names the Spaces it still owns (`owned_spaces`), and `POST /v2/spaces/{space_id}/transfer` gives one to a person who has a Space of their own already.

The same with `curl`:

```bash
# Add a person who may read, and issue their key.
curl -sS -X POST "$MIRABASE_API_URL/v2/principals" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"kind": "human", "grant_capabilities": ["knowledge:read"]}'
# => {"id": "prn_...", "kind": "human", "capabilities": ["knowledge:read"], ...}

curl -sS -X POST "$MIRABASE_API_URL/v2/api-keys" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"actor_id": "prn_...", "name": "laptop", "grant_capabilities": ["knowledge:read"]}'
# => {"id": "...", "token": "...", ...}   The token is returned once.
```

Only a principal with `tenant_admin` can create principals or issue keys. Creating a principal needs a key of that principal that is not limited to Spaces or to a metadata scope. Issuing keys for another principal needs a key that is not narrowed in any way (Spaces, metadata scope, or fewer capabilities than its principal): the root key, or an unrestricted key of a `tenant_admin` principal. A narrowed key of a `tenant_admin` principal can issue keys only for its own principal, no wider than itself, and gets `403` for any other principal; a key limited to Spaces also gets `403` when it creates a principal; a key with a metadata scope cannot issue keys.

Request bodies say `grant_capabilities` and `actor_id`. A body that carries `capabilities` or `principal_id` is refused with `403 identity_override`.

## Space access

On the **Spaces** page, choose **Manage access** for a Space. The panel lists the members of that Space.

| Column | Meaning |
|---|---|
| Role | Owner, editor (reads and writes) or viewer (reads). A Space has one owner; the owner's row cannot be changed. |
| Others' files | `Write directly` or `Propose changes`. Applies to agents that edit files of other members; a new file is written directly either way. |
| Read folder | The folder the member reads inside. Empty means the whole Space. |
| Write folder | The folder the member writes inside. Empty means no limit beyond the read folder. |

Changing the list takes the `knowledge:manage` capability and being the owner of the Space; the panel says which is missing instead of showing buttons that would fail. On Mirabase Cloud the action is shown to the team's Owner and Admins.

| Action | What the console sends |
|---|---|
| Add member, Edit access | `PUT /v2/spaces/{space_id}/members/{principal_id}` with `role`, `write_mode`, `read_root`, `write_root` |
| Remove member | `DELETE /v2/spaces/{space_id}/members/{principal_id}` |

A folder is a path such as `/docs/drafts`. It must exist, except for a management key, which makes it. Sending `null` clears it. The write folder must be inside the read folder: the console refuses anything else before sending, and the engine answers `422 write_root_outside_read_root`. A folder that a membership refers to cannot be deleted until the membership changes. A member with a read or write folder cannot change the Space's name, description or `external_id`; the engine answers `403 outside_write_root`.

```bash
# An agent that may read /docs, write in /docs/drafts, and must propose changes to files of others.
curl -sS -X PUT "$MIRABASE_API_URL/v2/spaces/$SPACE_ID/members/prn_..." \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"role": "editor", "write_mode": "proposal", "read_root": "/docs", "write_root": "/docs/drafts"}'
```

## Management keys

A management key (`mb_manage_…`) creates, renames and deletes Spaces, sets who can use them, creates and removes agents, and issues, narrows and revokes their keys. Only the engine's or the account's Owner creates one, in the console on the **Agents** page or with `POST /v2/management-keys`. Use it for a setup script, so that the script does not need a key that reads everything.

The key itself reads and writes no content: files, memories, search and answers return `403 management_key_route_unavailable`. **Whoever holds it can still get to content in two steps, so keep it like the Owner's password:**

- It can add an agent to any shared Space, and to the Owner's own default Space, and issue that agent a key. The default Spaces of other people stay closed to it.
- It can issue another key for an agent the Owner created. That key reads what the agent reads, **the agent's own default Space included**. When you give each colleague an agent and a key, their private notes are in that Space, and the holder of a management key can reach them, as you can. Agents that another Admin created are closed to it.

Every step is in the audit log (`GET /v2/audit/events`), with the management key that took it. Give the key an expiry date, revoke it when the setup is done, and do not give it to an agent that can run commands: `agent_use` keeps key issuing out of the MCP tools, not out of the REST API.

## Groups of agents

A group is a set of agents that share one Space, each with its own key. The CLI sets one up with one command. Its keys open that Space and no other, so the agents of two groups cannot search, read or write each other's content.

The command needs a CLI newer than 0.12.0 ([install](../clients/mirabase-cli/README.md#install); `mirabase group --help` prints its usage when yours has it) and a [management key](#management-keys) of the account's Owner, which engine 0.12.0 or newer has. On the starter, make one with the root key. This puts a key that ends after a day in a file only you can read, and does not show it:

```bash
(
  umask 077; mkdir -p ~/.config/mirabase
  eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"
  jq -n '{name: "groups", expires_at: (now + 86400 | todate)}' |
    curl -fsS -X POST "$MIRABASE_API_URL/v2/management-keys" -H "Authorization: Bearer $MIRABASE_API_KEY" \
      -H "Content-Type: application/json" -d @- |
    jq -er '"# " + .id, "MIRABASE_MANAGEMENT_KEY=" + .token' > ~/.config/mirabase/manage.env
)
export MIRABASE_API_URL=http://127.0.0.1:4010   # leave it out for Mirabase Cloud
```

**This file opens every group.** An agent that runs commands as you can read it, and can then give itself access to any shared Space. Set the groups up first, and [end the key](#end-the-management-key) before you start an agent.

Then make the group. The command shows what it will do and asks before it does it. In a script, `--yes` agrees beforehand; without it and without a terminal, nothing changes and the exit code is 1.

```bash
mirabase group create web-team --agents planner:lead,coder,auditor:reader --connect codex --key-file ~/.config/mirabase/manage.env
```

End the management key as below, and start an agent in each terminal. `run` needs no management key:

```bash
mirabase group run web-team planner -- codex   # "Plan the login page. Save the plan to /plan.md in the Mirabase Space ext:web-team."
mirabase group run web-team coder -- codex     # "Read /plan.md in the Mirabase Space ext:web-team, do step 1, and save what you did to /result.md there."
```

The agents hand work over through files like these: what one saves in the Space, the others can read and search at once. A `worker` that changes a file of another agent makes a [proposal](#reviews), which the `lead` accepts. For handoff notes written for you, use [`mirabase-team`](#handoffs-in-claude-code-and-codex) as well.

| Role | Its key | In the Space |
|---|---|---|
| `lead` | `knowledge:read`, `knowledge:write`, `memory:confirm` | Editor, writes directly |
| `worker` (when you name no role) | `knowledge:read`, `knowledge:write` | Editor; its changes to files of others wait for [review](#reviews) |
| `reviewer` | `knowledge:read`, `knowledge:write` | Editor, writes directly |
| `reader` | `knowledge:read` | Viewer |

- **The Space** is `ext:web-team`. It is made when it is not there, and otherwise used as it is. A default Space is refused, because it holds somebody's own notes.
- **The keys** end after 90 days (`--expires`). Each is in `~/.config/mirabase/team/<Space id>/<agent>.env`, mode 600, in a folder that Git ignores, and is never printed. A key folder that other users can write to is refused. `group run` puts the agent's key into the environment of one command and takes a management key out of it. An agent that can run commands as you can still open the key files of the others: on one computer, a group separates content by key, not programs from each other.
- **`--connect`** adds the MCP entry to Claude Code (`.mcp.json` in the current directory), Codex, Cursor or DeepSeek Harness. The entry names the variable and holds no key, so all agents of the group share it. `remove` and `revoke` leave the entry there; without a key it opens nothing.
- **Running it again** changes nothing for an agent that is set up, and sets up the others. When a run was killed just as it made a key, the next one names that agent and the `group add ... --new-key` that repairs it. On another computer it does not take over an agent: use another name there, or `group add web-team coder --new-key`, which ends the key on the first computer.

```bash
mirabase group list web-team             # the Space id, roles, when the keys end and when they were last used
mirabase group add web-team tester:reader
mirabase group remove web-team coder     # its key stops working at once
mirabase group revoke web-team           # the same for every agent of the group
```

These take `--key-file` or `MIRABASE_MANAGEMENT_KEY` too. `remove` and `revoke` delete no content: the Space, its files and memories stay, with the names of who wrote them. An agent that also has keys for other places keeps those. An agent that you remove and add again is a new agent: files it wrote before count as files of others.

**When you cut off a leaked key, read what the command says.** It knows the agents of a group by their keys, also after the Space, the agent or the key was renamed. Only on a computer without the key files, a renamed key looks like one that somebody else made. `remove` and `revoke` exit with 1 when they cannot tell, or find nobody to take out while others than the owner can use the Space, and name who still has access. `mirabase space access ext:web-team` lists them and can end it.

After a Space was deleted, `group revoke` ends what is left of its keys and removes their files. So does `group create` with the same name.

### End the management key

When the groups are set up, end the key and delete its file. Make a new one when you change a group. On the starter, with the file from above:

```bash
(
  eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"
  curl -fsS -X DELETE "$MIRABASE_API_URL/v2/management-keys/$(sed -n 's/^# //p' ~/.config/mirabase/manage.env)" \
    -H "Authorization: Bearer $MIRABASE_API_KEY" > /dev/null && rm ~/.config/mirabase/manage.env
)
```

On Mirabase Cloud, revoke it in the console on the **Agents** page and delete the file.

### Handoffs in Claude Code and Codex

The [`mirabase-team`](https://github.com/mirabase/skills#several-agents-in-roles) script adds handoff notes and edit leases to a checkout. It takes an agent of the group as its role. `mirabase group list web-team` prints the Space id:

```bash
git clone --depth 1 https://github.com/mirabase/skills ~/.local/share/mirabase-skills
node ~/.local/share/mirabase-skills/bin/mirabase-team.mjs assign --role coder --space col_... --api-url "$MIRABASE_API_URL" --dir ~/code/web
```

For Mirabase Cloud, use `--api-url https://api.mirabase.io`. The script writes its own MCP entry for Claude Code, and stops when the folder's `.mcp.json` has one from `--connect claude-code`. Leave out that option for a folder that uses the script, or add `--mcp none` and start Claude Code with `mirabase group run`.

## Reviews

When a membership says `proposal`, an agent that edits another member's file sends the write with the header `Prefer: handling=proposal`. The engine answers `202` with a proposal ID and leaves the file as it was. Without the header the write is refused with `403 proposal_required`. The MCP file tools always send the header; the SDKs have a call that sends it.

Only a change to an existing file of someone else waits for review. A new file, and a later change to a file the agent created, is written directly: over REST, on `/mcp` and with `mira_save` on `/mcp/lean`. The same holds when the agent merges a [branch](architecture.md#an-agent-on-a-branch): it can merge its new files itself. To review new files as well, give the agent a write folder such as `/docs/drafts` and move what you accept out of it, or create the file yourself first, so that the agent's text for it becomes a proposal.

Open **Reviews** in the self-hosted console to see what is waiting in the Space chosen in the sidebar; **All Spaces** lists the proposals of every Space. The sidebar shows the number of open proposals in the chosen Space once it has been read. Each row is one proposed change: the file, the agent that proposed it and when, and the Space when every Space is listed. **View changes** opens the proposal with its difference from the version it was made against.

| Action | What the console sends | Result |
|---|---|---|
| List | `GET /v2/spaces/{space_id}/proposals?status=open&limit=100` | Oldest first. Other statuses: `approved`, `rejected`, `withdrawn`. The console reads the oldest 100 proposals of the Space, or under **All Spaces** of 20 Spaces, and says when either is cut. |
| View changes | `GET /v2/proposals/{id}` and `GET /v2/proposals/{id}/diff` | The proposal and a unified diff |
| Approve change | `POST /v2/proposals/{id}/approve` | The proposed content becomes a new version of the file |
| Reject change | `POST /v2/proposals/{id}/reject` | The file stays as it is |

Who may decide: the owner of the Space, or an editor whose own writes are not limited to proposals, with the `knowledge:write` capability. The console hides the two buttons from a key without `knowledge:write` and from the proposal's own author; anyone else who is not a reviewer sees them, and the engine refuses the decision with its own message. The agent that made a proposal can take it back with `POST /v2/proposals/{id}/withdraw`.

If someone else decided first, the engine answers `409 proposal_closed` and the console shows that sentence and reads the list again. If the file has a new version since the proposal was made, the answer is `409 proposal_conflict`, even when the two edits touch different lines: a proposal is not rebased onto the new version. Reject it and let the agent propose again from the current version.

Reading and deciding proposals takes an API key. The self-hosted console forwards every request with the key `mirabase web` holds, so Reviews works there as soon as the key can see the Space. A Mirabase Cloud console session cannot read proposals yet, so the Mirabase Cloud console does not list Reviews; review there with an API key through the API or the SDKs.

## See also

- [Concepts: access control](concepts.md#access)
- [REST API](api.md): authentication, errors and the OpenAPI document with every route named here
- [Security model](security-model.md): what a stored file can do to an agent, and the recommended settings for agents that write

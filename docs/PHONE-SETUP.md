# Using it from a phone

Optional, and off until you set it up. The phone reaches the widget through a login you control, and the computer opens no ports to the internet. How it is protected is described under "The phone door" in [ARCHITECTURE.md](ARCHITECTURE.md).

This page uses placeholders. Replace `agents.example.com` with your own hostname, `you@example.com` with your email, `<your-team>` with your Cloudflare team name and `<AUD tag>` with the tag of your Access application. It was set up and tested with one Android phone (Chrome). Other phones have not been tested.

## What you need

- Agent Widget installed and running on the computer
- A domain managed by Cloudflare, and Cloudflare Zero Trust (Access)
- [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) on the computer, signed in with `cloudflared tunnel login`

## Set it up

Do step 1 first, so the address already asks for a login when it goes online.

1. **Create the login (Cloudflare Access).** Add a self-hosted application for `agents.example.com`. Give it its own policy that includes only `you@example.com`, with the one-time-PIN login, and turn on the HTTP-only and binding cookies. The owner's set-up uses a one-week session. Copy the application's audience tag (`<AUD tag>`).
2. **Create the tunnel.** Run `cloudflared tunnel create agent-widget`. Note the tunnel ID and the path of the credentials file it prints.
3. **Give the tunnel its own config file**, for example `%USERPROFILE%\.cloudflared\agent-widget.yml`:

   ```yaml
   tunnel: <tunnel ID>
   credentials-file: <path of the credentials file>
   ingress:
     - hostname: agents.example.com
       service: http://127.0.0.1:47616
     - service: http_status:404
   ```

4. **Point the hostname at the tunnel.** In Cloudflare's DNS settings, add a proxied CNAME record for `agents.example.com` with the target `<tunnel ID>.cfargotunnel.com`. If you use `cloudflared tunnel route dns` instead, always pass `--config` with the file from step 3. Without it, `cloudflared` reads its default `config.yml`, and the hostname can end up on another tunnel on the same machine.
5. **Tell the hub**, in a terminal in the project folder:

   ```powershell
   node dist/hub/cli.js remote-setup --hostname agents.example.com --team <your-team> --aud <AUD tag> --email you@example.com --tunnel-config "$env:USERPROFILE\.cloudflared\agent-widget.yml"
   npm run hub:stop
   ```

   Type your own values without the angle brackets, which PowerShell would read as redirections. A running widget starts the hub again within 15 seconds, and the hub then runs the tunnel itself. `node dist/hub/cli.js remote-status` shows the settings.

The hub keeps its own list of allowed email addresses (`--email`, separated by commas) on top of the Cloudflare policy. Without at least one, the phone door stays closed.

## Pair the phone

1. Open `https://agents.example.com` on the phone, enter your email, and type the code Cloudflare sends you.
2. Tap **Ask the computer for a code**.
3. Type the code that the widget shows on the computer.

## What the phone can do

- See the same agents as the computer, and read the messages of Claude Code chats.
- Answer prompts and questions, when answering is turned on at the computer. A command, a read or an edit can be allowed only when the phone shows all of it. Anything longer, and tool calls such as MCP servers, can be denied but not allowed. A few sensitive targets, such as Claude Code's own settings, can never be allowed from a phone.
- Start a chat in one of your projects and reply to it, when answering is turned on (see [USAGE.md](USAGE.md#starting-a-chat-from-here)). A chat cannot be started from the phone in a folder that Claude Code was never told to trust.
- Turn answering off, but not on. While it is off, the phone cannot answer, start chats or write to them. It can still stop a chat that was started from here.

It works while the computer is on and the hub is running.

## Notifications and the home screen

Tap the bell at the top of the phone page and turn notifications on. The phone then buzzes when an agent needs you (a permission prompt or a question) and, unless you untick it, when one has finished, also with the page closed. While you use the computer the phone stays quiet, because the widget already shows and sounds everything: it speaks up after two minutes without keyboard or mouse input, or as soon as you lock the computer. An option turns them on at the computer too. A notification names the project, the chat and the tool, never the command, and tapping it opens that chat. The same screen has **Send a test**, and on Android **Add to home screen** (or Chrome's menu, Add to home screen), which puts an Agent Widget icon on the phone that opens full screen like an app. If notifications stop reaching the phone, the page turns them on again by itself the next time you open it, or, when the phone no longer allows them, says so at the top with a link to turn them on again.

## Manage it

| Command or file | What it does |
|---|---|
| `npm run devices` | Lists the paired phones |
| `npm run devices:forget` | Unpairs all phones at once |
| `npm run remote:off`, then `npm run hub:stop` | Turns the phone door and its tunnel off |
| `%USERPROFILE%\.agent-widget\remote.log` | Records every change made from a phone, and refused requests (repeats of the same refusal are limited) |

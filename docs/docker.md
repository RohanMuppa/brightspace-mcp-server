# Running it on a server with Docker

For a student who wants the Brightspace server always on, on their own Linux server or VPS, so that phone apps and AI agents can check Brightspace while their laptop is off, and for an AI agent setting this up for them. You need to be comfortable with SSH and a terminal. Everyone else should use the normal install in the [README](../README.md#install): it needs no server and no Docker.

The container runs the [shared HTTP server](shared-server.md): one copy that every AI app connects to by URL. It signs in to Brightspace with the same headless browser and the same MFA prompts as on a laptop. It fits a 1 vCPU, 1 GB RAM, 10 GB disk VPS, including the free ones from Oracle Cloud:

| | Use |
|-|-----|
| Memory | 80 to 180 MB idle, plus about 15 MB for HTTPS. Up to about 450 MB for the few seconds a sign-in runs the headless browser. Capped at 768 MB |
| Disk | About 1.4 GB for the image, plus your saved session and any files you download. With Docker and a 1 GB swap file, a fresh Debian server uses under 5 GB in all |
| CPU | Next to nothing between questions. A sign-in takes a few seconds of one core. The first build takes about 3 minutes on one core |

## What you need

- A Linux server you can SSH into, x86-64 or ARM64, with [Docker Engine](https://docs.docker.com/engine/install/) and its Compose plugin. After installing Docker, let your login use it, then log out and back in:
  ```bash
  sudo usermod -aG docker $USER
  ```
- About 3 GB of free disk while the image builds. Afterwards `docker builder prune -a` gives back the 2 GB the build left behind.
- **Swap, if the server has about 1 GB of memory.** Building the image needs about 300 MB at once, which leaves a 1 GB server with almost nothing spare. The setup offers to add a 1 GB swap file when it sees less than 1.5 GB of memory and no swap. To add it yourself first:
  ```bash
  sudo fallocate -l 1G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
  ```
- Your school, username and password, and your phone for the sign-in approval.
- **For phone and cloud apps:** a domain name you can add a DNS record to, and port 443 open to the internet. See [Phone, web and cloud apps](#phone-web-and-cloud-apps-https) before you start.

## Set it up

1. **Get the files** on the server:
   ```bash
   git clone https://github.com/RohanMuppa/brightspace-mcp-server.git
   cd brightspace-mcp-server
   ```
2. **Run the setup**, with your school's flag from the [school table](../README.md#does-my-school-work) and your own [time zone](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones), so "due tomorrow" means your tomorrow:
   ```bash
   sh docker/setup.sh --tudelft --username <your username> --timezone Europe/Amsterdam
   ```
   - For a school with no flag, use `--url https://<the address you open to see your courses>` instead.
   - For phone and cloud apps, add `--domain <your domain name>`, after its DNS record and port 443 are ready ([how](#phone-web-and-cloud-apps-https)).
3. **Sign in when it asks.** Type your password (it shows as asterisks) and choose how you confirm sign-in. Approve on your phone if your school asks. The setup then restarts the server and prints how to connect.

That's all. The setup:

- creates the [two secrets](#your-token-and-keyring-password) the first time, and keeps them every time after;
- offers a swap file on a server with about 1 GB of memory;
- saves your time zone and domain in `.env`;
- builds the image and starts the server, which takes a few minutes the first time on a small server;
- saves your school and username, signs you in, and restarts the server.

Run it again at any time, with or without options: it keeps your secrets, settings and sign-in. `sh docker/setup.sh --help` lists every option.

The server signs in again by itself when the session expires. Any MFA number to approve comes back in the chat's answer, as described in [Signing in](sign-in.md).

Every other command works by putting `docker compose exec -it brightspace brightspace-mcp-server` where a guide says `npx -y brightspace-mcp-server@latest`. For example, `doctor` checks the whole setup:

```bash
docker compose exec brightspace brightspace-mcp-server doctor
```

### If an AI agent is setting this up

The agent can do everything except two things that are the student's own: signing in, and handling the token.

- **Agent:** run the setup with `--no-sign-in` added. It stops before sign-in and prints the one command the student runs next.
- **Agent:** never read, print or copy `secrets/http_token` or `secrets/keyring_password`, and never run `--show-token`. Anything you print can end up in the chat's history. The setup and the server never print them.
- **Student:** run `sh docker/setup.sh` yourself, in your own SSH session, to sign in. When an app asks for the token, get it with `sh docker/setup.sh --show-token` and paste it in yourself.

## Your token and keyring password

The setup makes two random secrets on the server, in the `secrets/` folder, the first time it runs. Each is 64 characters from `openssl rand -hex 32`. Only your login on the server can open the folder.

| Secret | What it does | Who needs it |
|--------|--------------|--------------|
| `secrets/http_token` | The server's password. An app sends it with every request, or you type it once to approve a phone or cloud app | You, when you connect an app |
| `secrets/keyring_password` | Encrypts your saved Brightspace password and session on the server's disk | Nobody: the server reads it at start |

- **See the token:** `sh docker/setup.sh --show-token`, in your own terminal. It prints only to a terminal, so an AI agent running it gets an error instead of the token. Save it in your password manager: you'll paste it on your phone.
- **Change the token:** `sh docker/setup.sh --new-token`. Phone and cloud apps you already approved stay connected. Anything that sends the token itself (an SSH tunnel setup, Claude Code's `--header`) needs the new one.
- **If the token leaked** (you pasted it into a chat, a screenshot, a shared file): run `sh docker/setup.sh --new-token`, then `sh docker/setup.sh --disconnect-apps`, which signs out every approved app. Connect and approve your own apps again.
- **Never change the keyring password.** A different one can't open what was saved, and you would have to sign in from scratch.
- **Back up** the `secrets/` folder and the `brightspace-data` volume together. Neither is any use without the other.

Making the secrets by hand instead, for example to read what happens first:

```bash
mkdir -p secrets && chmod 700 secrets
openssl rand -hex 32 > secrets/http_token
openssl rand -hex 32 > secrets/keyring_password
chmod 644 secrets/*
```

The files must be readable by the container's own user, which is usually not your login. The folder's `chmod 700` keeps other people on the server out.

## Connect your AI app

The server's own port, 18765, is open only on the server itself. Reach it from anywhere through HTTPS on your own domain, phone apps and agents included, or from your own computer through an SSH tunnel.

### Phone, web and cloud apps (HTTPS)

Apps that only take a URL need a public HTTPS address: Claude's custom connectors (on the web, in the phone app, and agents that run on Anthropic's servers) and ChatGPT's. They can't send the token, so the server signs them in with OAuth instead, and you approve each app once with the token.

1. **Point a name at the server.** At your domain's DNS provider, add an `A` record from a name such as `mcp` to your server's public IPv4 address. Check it from your computer: `nslookup mcp.example.com` shows that address.
2. **Open port 443 (TCP)** to the internet in your cloud provider's firewall. Port 80 can stay closed: the certificate is fetched over 443. Docker opens the port in the server's own firewall by itself.
   - On Oracle Cloud: Networking → Virtual cloud networks → your network → Security → its security list → Add Ingress Rules, with source `0.0.0.0/0`, protocol TCP and destination port `443`.
   - On other providers, it's the "security group" or "firewall" of the server.
3. **Turn it on** by running the setup with your domain:
   ```bash
   sh docker/setup.sh --domain mcp.example.com
   ```
   This adds [Caddy](https://caddyserver.com), which gets a free certificate from Let's Encrypt within a minute. `docker compose logs caddy` says "certificate obtained successfully".
4. **Add the connector** in your app, with the URL `https://mcp.example.com/mcp` and no client ID or secret. In Claude, it's "Add custom connector" under Connectors in Settings. In ChatGPT, add a custom MCP server and choose OAuth as the authentication.
5. **Approve it.** The app opens a page on your server titled "Connect an app". Check that "Returns to" is the app you are adding (`claude.ai`, `chatgpt.com`), paste the token, and tap Approve. The app stays signed in from then on, also after restarts.

What protects your courses here:

- Only the MCP endpoint and its sign-in pages are reachable. Every other address is a 404.
- Each app needs your approval with the token. After 10 wrong tokens in 15 minutes, approvals pause for 15 minutes. Apps already approved keep working.
- An app's access token lasts an hour, and its sign-in lasts 90 days from its last use. Only scrambled (hashed) copies of tokens are stored.
- `sh docker/setup.sh --disconnect-apps` signs out every app at once.

### From your computer (SSH tunnel)

For apps on your own computer that can send a header, no domain is needed. Keep this running on your computer while you chat:

```bash
ssh -N -L 18765:127.0.0.1:18765 <you>@<your server>
```

Your app now reaches the server at `http://127.0.0.1:18765/mcp`, as if it ran on your computer. Point the app at that URL with the token:

- **Codex:** follow steps 1, 3 and 4 of [Running the shared server yourself](shared-server.md#running-the-shared-server-yourself-optional). Skip step 2: the container is the server.
- **Claude Code:**
  ```bash
  claude mcp add --transport http brightspace http://127.0.0.1:18765/mcp --header "Authorization: Bearer <token>"
  ```
- **Any other app** that connects to a Streamable HTTP URL: give it the URL and the header `Authorization: Bearer <token>`.

## Keeping it running

- **Logs:** `docker compose logs -f`. Docker keeps at most 30 MB per container.
- **Update:** `git pull`, then `sh docker/setup.sh`. Your secrets, sign-in, settings and approved apps are kept. Then `docker image prune` and `docker builder prune -a` delete the old image and the build's leftovers.
- **Stop:** `docker compose down`. Calls in progress finish first. Your sign-in and settings stay in the `brightspace-data` volume.
- **Downloads** that you ask the AI app for are saved on the server, under `/data` in the container (the `brightspace-data` volume). Watch the disk if you download whole courses.
- **Sign out of Brightspace:** `docker compose exec -it brightspace brightspace-mcp-server auth --logout`.
- **Remove everything**, sign-in included: `docker compose down -v`. That deletes your saved password and session.

## If something goes wrong

**The setup says "cannot reach Docker".** Your login isn't in the `docker` group yet. Run `sudo usermod -aG docker $USER`, log out and back in, and run the setup again.

**"the keyring on the data volume did not unlock"**, and the container keeps restarting. `secrets/keyring_password` no longer holds the password the keyring was created with. Put the old one back. If it is lost, delete what was saved and set it up again:

```bash
docker compose down -v
sh docker/setup.sh
```

**"no keyring password" or "cannot read /run/secrets/..."**, and the container keeps restarting. A secret file is missing or not readable by the container. Run `sh docker/setup.sh`: it creates what is missing and fixes the file modes.

**The app says 401 Unauthorized.** It sent a wrong or missing token. Copy it again with `sh docker/setup.sh --show-token`, with no space or line break around it.

**The app can't connect or sign in over HTTPS.** Open `https://<your domain>/.well-known/oauth-authorization-server` in a browser. If it doesn't load, check the DNS record, port 443 in your cloud firewall, and `docker compose logs caddy`. If it loads but shows no `issuer`, the domain isn't set: run `sh docker/setup.sh --domain <your domain>`.

**"Too many wrong tokens".** Someone, maybe you, typed a wrong token on the approval page 10 times. Wait 15 minutes. Apps already approved are not affected.

**The app says 403 "unexpected Host header".** You reached the server by a name it was not told about. Run the setup with `--domain` for that name, or use the SSH tunnel. If you changed the port in `compose.yaml`, keep both numbers the same.

**The build stops with "killed" or exit code 137, or the container stops during sign-in.** The server ran out of memory. Add the swap file from [What you need](#what-you-need) and run the setup again. Check that nothing else on the server uses most of the memory (`free -m`): the container needs about 450 MB while it signs in.

Sign-in problems are the same as on a laptop: see [Troubleshooting](troubleshooting.md).

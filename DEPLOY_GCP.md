# Moving SalonHub and Shifain to Google Cloud

Both websites run on **one Compute Engine server in Mumbai**: the same Docker
setup as [DEPLOYMENT.md](DEPLOYMENT.md), just on Google Cloud instead of AWS.

```
                       ┌── salonhub.in ──▶ React app; /api and /socket.io ──▶ backend (FastAPI, 1 worker) ──▶ MongoDB Atlas (SalonHub, Mumbai)
 Browser ──HTTPS──▶ Caddy
                       └── shifain.com ──▶ shifain (Next.js) ──────────────────────────────────────────────▶ MongoDB Atlas (Shifain, Mumbai)
```

**Why one server and not Cloud Run?**
- SalonHub's backend must run as exactly one always-on process, because its scheduled
  WhatsApp jobs and live queue (Socket.IO) live in memory.
- Shifain also does work after a response is sent.
- A small VM suits both and costs a fraction of two always-on Cloud Run services.

**Estimated cost** (Mumbai, on-demand; check the console's price preview):

| Item | Per month |
|---|---|
| e2-small server (2 vCPU shared, 2 GB) | about $15 |
| Static IP | about $3.6 |
| 30 GB balanced disk | about $3 |
| **Total for both sites** | **about $22** |

Daily disk snapshots are off by default (`SNAPSHOTS=true` turns them on, under $1 a month).
The data lives in MongoDB Atlas and the code and settings can be redeployed, so the
server's own disk holds nothing that cannot be rebuilt.

New Google Cloud accounts get $300 of free credit for 90 days.

**What stays where it is:** both MongoDB Atlas databases (already in Mumbai, AWS
ap-south-1), the domains, and every third-party account (Twilio, Meta, Cashfree,
Resend, Telegram, ElevenLabs).

---

## Step 1: Google Cloud project and billing (you, 10 min)

1. Go to <https://console.cloud.google.com/>, sign in, and accept the terms.
2. Top bar → project picker → **New project**. Name it `salonhub-shifain`, then **Create**.
   You can reuse the project that holds SalonHub's Google sign-in client.
3. **Billing** → link a billing account (card) to the project.
   Compute Engine won't start without billing.
4. **Billing → Budgets & alerts → Create budget**: set $30 a month, with an email alert at 50%, 90% and 100%.

## Step 2: Create the server (you run one command, 5 min)

Click the **>_** icon at the top right of the console. A terminal called Cloud Shell
opens, already signed in. Paste:

```bash
gcloud config set project YOUR_PROJECT_ID          # shown on the console home page
git clone https://github.com/carohitkataria/SalonApp4.1.git
cd SalonApp4.1 && git checkout claude/gcp-hosting   # skip once this branch is merged
bash deploy/gcp/create-server.sh
```

The script does five things:
1. Turns on Compute Engine.
2. Reserves a **static IP**.
3. Opens ports 80 and 443.
4. Schedules **daily disk snapshots**, kept 7 days, only with `SNAPSHOTS=true`.
5. Creates `salonhub-shifain`: Ubuntu 24.04, `e2-small`, 30 GB, Mumbai.

At first boot the server installs Docker, 2 GB of swap and automatic security updates
by itself. **Write down the IP it prints.**

To use a bigger machine, run `MACHINE=e2-medium bash deploy/gcp/create-server.sh` (4 GB, about $30 a month).

## Step 3: Get the code onto the server (5 min)

Open the server's terminal in either of two ways:
- **Compute Engine → VM instances → `salonhub-shifain` → SSH**, or
- in Cloud Shell: `gcloud compute ssh salonhub-shifain --zone asia-south1-a`

Wait about 3 minutes after Step 2, so the first-boot setup can finish. Then run:

```bash
docker --version || { echo "Setup still running, wait a minute"; }
sudo usermod -aG docker $USER      # then close the SSH window and open it again
```

Back in a new SSH window:

```bash
git clone https://github.com/carohitkataria/SalonApp4.1.git ~/salonhub
git clone https://github.com/carohitkataria/shifain.git ~/shifain
cd ~/salonhub && git checkout claude/gcp-hosting    # skip once merged
```

Both repositories are public, so no key is needed.

## Step 4: Settings files (you, 15 min)

Follow [DEPLOYMENT.md Step 6](DEPLOYMENT.md#step-6-fill-in-the-settings-files-15-min) exactly.
You need four files:

| File | What goes in it |
|---|---|
| `~/salonhub/.env` | The domains, plus the line that adds Shifain |
| `~/salonhub/backend/.env` | SalonHub backend: copy from Emergent's `backend/.env` |
| `~/salonhub/frontend/.env` | SalonHub frontend: copy from Emergent's `frontend/.env` |
| `~/shifain/.env` | Shifain: copy from **Render → shifain → Environment** |

The secrets stay in these files on the server. They don't go into Git or Google Cloud.

If you haven't yet made SalonHub's Google sign-in client and Gemini key
([DEPLOYMENT.md Steps 1–2](DEPLOYMENT.md#step-1-google-sign-in-client-10-min)), do it now,
in the same Google Cloud project.

**MongoDB Atlas:** both projects already allow connections from anywhere (`0.0.0.0/0`),
so the server reaches them as is. You can make this tighter later: replace that entry
with the static IP from Step 2, in both Atlas projects.

## Step 5: Test on new subdomains (20 min + testing)

1. Add DNS **A records** pointing at the static IP:
   - `new.salonhub.in`
   - `new.shifain.com`: `shifain.com`'s DNS is at **Wix → Domains → shifain.com → DNS records**.
2. On the server:

```bash
cd ~/salonhub
./deploy/update.sh       # builds the three apps one by one (~15 min the first time)
docker compose ps        # backend, web and shifain: all "running"
curl -s https://new.salonhub.in/health
curl -s https://new.shifain.com/api/health
```

3. Run the checklist in [DEPLOYMENT.md Step 8](DEPLOYMENT.md#step-8-test-on-the-subdomains).
   Emergent and Render keep serving the live sites meanwhile.

## Step 6: Switch the real domains (≈30 min each, at a quiet hour)

Follow [DEPLOYMENT.md Step 9](DEPLOYMENT.md#step-9-switch-the-real-domains-30-min-each-at-a-quiet-hour).
Point `@` and `www` of each domain at the static IP, then confirm the webhooks:
Meta, Cashfree and Twilio for SalonHub, Telegram for Shifain.

Keep Emergent and Render running for 2–3 days as a fallback, then cancel them.
On Render, **suspend** the Shifain service first and delete it a week later.

---

## Day-to-day

| Task | Where | Command |
|---|---|---|
| Deploy new code (both sites) | server | `~/salonhub/deploy/update.sh` |
| Logs | server | `cd ~/salonhub && docker compose logs -f --tail=200 backend` (or `shifain`, `web`) |
| Restart one app | server | `docker compose restart shifain` |
| Stop / start the whole server | Cloud Shell | `gcloud compute instances stop salonhub-shifain --zone asia-south1-a` (`start` to resume; the IP stays) |
| Restore yesterday's server (only with `SNAPSHOTS=true`) | Console | **Compute Engine → Snapshots** → pick one → **Create instance** |
| Bigger machine | Cloud Shell | stop it, then `gcloud compute instances set-machine-type salonhub-shifain --zone asia-south1-a --machine-type e2-medium`, then start |
| Run a Shifain database script once (e.g. a picture import) | Cloud Shell | `gcloud compute instances add-metadata salonhub-shifain --zone asia-south1-a --metadata shifain-db-job=hospital-media.mjs,shifain-db-job-id=$(date +%s),deploy-rev=$(date +%s)`; add `shifain-db-job-args=--dry-run` to try it first. The output appears in the serial console as `db-job:` lines. Only scripts in shifain's `scripts/db/` run, and each job id runs once. |

## Troubleshooting (Google Cloud specific)

The rest is in [DEPLOYMENT.md → Troubleshooting](DEPLOYMENT.md#troubleshooting).

- **The site doesn't open and the certificate never arrives:**
  - DNS isn't pointing at the static IP yet; check with `dig +short new.salonhub.in`.
  - Or the VM is missing the `web` network tag, which opens ports 80 and 443.
    Check **VM → Edit → Network tags**.
- **`docker: permission denied`:** run `sudo usermod -aG docker $USER`, then reconnect over SSH.
- **`create-server.sh` says billing is disabled:** link a billing account to the project (Step 1).

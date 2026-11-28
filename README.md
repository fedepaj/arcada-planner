# Arcada Planner v2

A free, browser-based 2D floor plan editor you can **host in your homelab and design together**. Draw walls, furnish rooms from a catalog of 80+ items, manage multiple floors, and print your plans.

**Cooperative edition adds:**

- 👥 **Live co-editing** — everyone who opens the planner sees each other's changes and cursors instantly
- 📐 **Room areas** — close a loop of walls and the room's net floor area (m²) appears inside it
- 🏠 **Whole-house total** — total m² of all rooms on all floors, top-right corner
- 🗂️ **Layout versions** — duplicate the plan, try alternatives ("Open kitchen", "Bigger bedroom"…) and switch between them
- 🔗 **Guest links** — share one layout with a friend, architect or builder as *view only* or *can edit*; switch it off any time
- 🐳 **Homelab ready** — one Docker container, data in a folder, optional shared password, daily backups

> **Credit:** This project is heavily inspired by (and shares its name with) the original [Arcada](https://github.com/mehanix/arcada) floor planner. We rewrote the entire codebase from scratch with a different tech stack and added new features.

![Editor overview](docs/screenshots/editor-overview.png)
<!-- TODO: replace with an actual screenshot -->

---

## How it works

### 1. Draw the walls

Select the **Wall** tool and click on the canvas to place nodes — walls are drawn automatically between them. Click on an existing wall to split it. Right-click a wall to mark it as **exterior** (thicker, darker).

![Wall drawing](docs/screenshots/wall-drawing.gif)
<!-- TODO: replace with a GIF -->

### 2. Furnish the rooms

Browse the catalog on the right panel: Bedroom, Kitchen, Living Room, Bathroom, Office, and more. Click any item to drop it on the canvas — it's auto-selected and ready to move.

![Furniture placement](docs/screenshots/furniture-catalog.gif)
<!-- TODO: replace with a GIF -->

### 3. Adjust everything

Click any furniture to select it. Drag to move, pull the corner handles to resize, or drag the top circle to rotate. The floating panel lets you type exact values in **cm** and **degrees**.

![Resize and rotate](docs/screenshots/resize-rotate.gif)
<!-- TODO: replace with a GIF -->

### 4. Multiple floors

Use the arrows in the toolbar to add and navigate floors. Each floor is independent — its own walls and furniture. Remove a floor with the trash icon.

![Multi-floor](docs/screenshots/multi-floor.png)
<!-- TODO: replace with a screenshot -->

### 5. Save, load, print

- **Save** your project as a `.arcada` file and load it back anytime
- **Ctrl+S** for quick save to browser storage
- **Print** renders all floors on A4 pages with measurements, ready for PDF or paper

![Print view](docs/screenshots/print-view.png)
<!-- TODO: replace with a screenshot -->

---

## Tools

| Tool | What it does |
|---|---|
| **Select** | Click to select, drag to move, pull handles to resize/rotate, drag wall nodes to reshape |
| **Wall** | Click to place wall nodes, click on walls to split them |
| **Erase** | Click any element to delete it |

## Controls

| Input | Action |
|---|---|
| **Right-click drag** | Pan the canvas |
| **Scroll wheel** | Zoom in / out |
| **Right-click on wall** | Toggle exterior / interior |
| **Snap dropdown** | Set snap precision: Off, 5, 10, 25, or 50 cm |

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| **Escape** | Return to Select tool |
| **Ctrl+S** | Quick save |
| **Ctrl+Z** | Undo |
| **Ctrl+Shift+Z** / **Ctrl+Y** | Redo |
| **Ctrl+C / V / X** | Copy / Paste / Cut furniture |
| **Delete** | Remove selected furniture |

---

## Self-hosting (homelab)

### Docker Compose (recommended)

```bash
git clone https://github.com/Anbut/arcada-planner-cooperative.git
cd arcada-planner-cooperative
docker compose up -d --build
```

Open `http://<your-server-ip>:8080` on every device (laptop, tablet, phone). Everyone on that address edits the same plans live.

Settings live in `docker-compose.yml`:

| Variable | Default | What it does |
|---|---|---|
| `APP_PASSWORD` | *(empty)* | Shared password for the household. Empty = no login screen |
| `BACKUP_KEEP` | `14` | Daily backups kept per layout |
| `PORT` | `8080` | Port inside the container |
| `DATA_DIR` | `/data` | Where layouts are stored |

**Your data** is in `./data` next to the compose file:

- `data/versions/*.json` — one file per layout version (saved automatically ~1 s after each change)
- `data/backups/` — one snapshot per layout per day; deleted layouts' backups are kept so you can recover them

To back up, copy the `data` folder. You can also download any layout as an `.arcada` file from the layout menu.

### Sharing a layout with guests

Click **Share** (next to the layout name) and pick:

| Option | Guests can… |
|---|---|
| **Not shared** | nothing; only your household can open the layout (default) |
| **View only** | look around, zoom, switch floors, see room areas, print |
| **Can edit** | change this layout live together with you |

Copy the link and send it. Guests:

- only ever see the layout you shared; your other layouts are hidden
- can't create, rename, delete or share layouts
- don't need the household password
- show up with a dashed avatar so you know who's a guest

Switching to **Not shared** or **New link** kicks out anyone using the old link right away.

> ⚠️ Set `APP_PASSWORD` if you share links. Without a password, anyone who can reach the planner has full access anyway, so guest limits only mean something with a password.

If you opened one of your own guest links and are now stuck in guest view, go to `/leave-guest` to switch back.

### Behind a reverse proxy

Works behind Nginx Proxy Manager, Traefik, Caddy, etc. Serve it from the root of a (sub)domain, e.g. `plans.home.lan`, and make sure **WebSockets are enabled** (the `/ws` path). With Caddy:

```
plans.home.lan {
    reverse_proxy 192.168.1.10:8080
}
```

Don't expose it to the internet without `APP_PASSWORD` (or your proxy's own authentication).

### Without Docker

```bash
npm ci
npm run build
DATA_DIR=./data APP_PASSWORD=changeme npm start
```

Requires Node.js 18+.

### Local mode

If the app is served without the server (e.g. GitHub Pages), it still works as a single-user editor: the top bar shows **Local mode**, and Save/Load use files as before.

---

## Gallery

<!-- TODO: add your screenshots and GIFs here -->

| | | |
|---|---|---|
| ![](docs/screenshots/editor-overview.png) | ![](docs/screenshots/wall-drawing.gif) | ![](docs/screenshots/furniture-catalog.gif) |
| Editor overview | Drawing walls | Placing furniture |
| ![](docs/screenshots/resize-rotate.gif) | ![](docs/screenshots/multi-floor.png) | ![](docs/screenshots/print-view.png) |
| Resize & rotate | Multiple floors | Print view |

---

## For developers

- [ARCHITECTURE.md](ARCHITECTURE.md) — how the code works under the hood
- [DEPLOY.md](DEPLOY.md) — how to build and deploy to GitHub Pages (single-user, local mode)

Development with live collaboration:

```bash
npm run dev:server   # collaboration server on :8080 (data in ./data)
npm run dev          # Vite on :5173, proxies /ws and /api to the server
```

---

## License

MIT

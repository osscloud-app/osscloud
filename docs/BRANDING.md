# Branding a workspace

Workspace admins set the company's look once, in the launcher: **People → Branding**. It's used by the launcher, the People and Notetaker pages, the hub's workspace button, and every app, inside the launcher and on its own. A new workspace can start in the company's colour: `scripts/new-workspace.sh … --brand-color '#0e7490'`.

## What you can set

- **Logo:** wide, for sign-in pages and apps that show a logo. PNG, WebP or SVG, up to 256 KB. Transparent backgrounds work best.
- **Icon:** square, at least 192 × 192 pixels. It's shown on the workspace button, in browser tabs and in the hub.
- **Brand colour:** for buttons, links, selected items and focus rings.
  - **Readability:** the preview shows how readable each pairing is, in light and in dark. Where your exact colour wouldn't give readable text (white text on yellow, say), a darker or lighter shade of it is used instead, and the page says which.
  - **Light and dark:** every page follows each person's Appearance (below), and their device's setting when it's Auto.
  - **Always readable:** the colour is used as text by some apps too, so in light mode it's dark enough to read on white and light grey, and in dark mode light enough to read on near-black and dark grey. A light colour (yellow, say) is a darker shade in light mode with white text on buttons; a dark one is a lighter shade in dark mode with black text.
- **Accent 2 (optional):** a second colour, only where an app has a second place for one:
  - **Chat:** the sidebar, with white text and a white marker on the selected channel;
  - **Invoices:** the secondary colour on invoices, quotes and emails;
  - **Help desk:** the background of the website chat's home screen.
  It's kept readable the same way as the brand colour. Without it, Chat's sidebar keeps Mattermost's own colour, Invoices uses a darker shade of the brand colour, and the website chat's home screen is white (dark in dark mode).
- **Font:** System (each device's own), Humanist, Geometric, Rounded, Neutral (Helvetica-like) or Serif (a classic book face). These use fonts already on people's devices, so pages stay fast and nothing is downloaded.
- **Corners:** square, rounded or soft.

Save, and the change shows at once on the page you're on and in the launcher. Anyone else sees it the next time a page loads. Saving also updates each app's own settings, which takes up to a minute, and the page then lists each app with **Done**, **Not needed** or **Failed** (with why):
- **Sign-in pages:** logo, tab icon and colours.
- **Chat:** the logo on its sign-in page and the team icon. These need PNG files.
- **Invoices:** the colours and logo on invoices, quotes, emails and the client portal. The logo needs a PNG. The client portal and payment page also get the brand's font and corners, with the workspace's page colours in light and dark.
- **Help desk:** logo, and the colours of the website chat and help centre.
- **Booking:** everyone's booking pages.
- **Sign:** the pages and emails people get when you send them something to sign.
- **Status page:** its accent colour.
- **Email marketing:** its email and landing page themes are updated at the next upgrade, or straight away when the server operator runs `scripts/setup-brand.sh` in the workspace folder on the server:
  ```bash
  ssh <server> 'cd /srv/workspaces/<id> && scripts/setup-brand.sh'
  ```

**Back to the default look** removes the logo, icon, colour and Accent 2, in the apps too.

## Brand voice

How the company sounds in social posts, in **People → Branding → Brand voice** (workspace admins only):

- **What the company does:** one paragraph.
- **Who it's for.**
- **Tone:** a few words, separated by commas (up to 6), for example "warm, plain, confident".
- **Words and phrases to use** and **words to avoid:** one per line.
- **Default hashtags:** separated by spaces (up to 10). They're used on networks that take hashtags.
- **Call to action** and its link (`https://`).
- **Example posts:** up to three posts you like, to show the style.

Click **Save brand voice**. Claude uses it when it drafts posts in the chat, in the weekly posts and requests in Social approvals, in the blog-post-to-social workflow, and in Social's own AI writer and idea generator (docs/SOCIAL.md). Saving the look or **Back to the default look** leaves it as it is.

## Appearance: Auto, Light or Dark

Each person chooses once, in the launcher's person menu (their initials, bottom left; inside the hub too): **Appearance: Auto, Light or Dark**. It applies to the launcher, the hub, People, Notetaker, the sign-in pages and every app, in the launcher and in their own tab. Auto follows the device. It's kept for the person, so their other devices and their other workspaces in the hub follow too.

- **Each app's own setting** is set to match when they choose. They can still change one app in its own settings, and that app keeps it until they choose Appearance again.
- **Apps that are open** change at once: the CRM, Chat, Booking, Sign, Projects, Help desk, Automations, Passwords, the Status page, Tables and Social. Invoices, Email marketing and the sign-in pages change the next time they load (Reload app).
- **Chat, Invoices and Email marketing** keep one theme per account. With Auto they follow the device you're using: the launcher tells the workspace when your device switches between light and dark. A theme you picked in Chat itself stays.
- **Apps on the company's own domain** (Sign or Invoices at `sign.acme.example`, say) follow it inside the launcher. In their own tab, Help desk, Sign and the Status page's admin follow it too, once the person has opened the launcher, and a change shows when they go back to the tab. Invoices and Booking are set on their server. Other apps there keep their own setting.

## Apps in the rail

Each person arranges the launcher's app rail for themselves. It's kept for the person, so their other devices follow.

- **Customize apps:** in the person menu (their initials, bottom left), or right-click an app's icon (long-press on a phone, or Shift+F10). Drag apps into order (the rail's icons can be dragged too while it's open), or use ↑ and ↓. **Hide** moves an app to More apps.
- **Quick menu on an icon:** Move up, Move down, Hide from the rail, Open in a new tab, Customize apps.
- **More apps:** the grid button at the bottom of the rail, there when something is hidden or doesn't fit. When the window is too short for every app, the ones at the end move here (the open app keeps its place on the rail) and come back when there's room. It lists them with their unread counts (the button shows the total) and opens them; **Show** puts a hidden one back. A hidden app that's open shows faded at the end of the rail until it's closed.
- **Find an app:** Ctrl+K (⌘K on a Mac), or Alt+K from inside an app, opens a search over every app, hidden ones too, and the person's quick actions.
- **Alt+1…9** open the apps in the person's order.
- **New apps** added to the workspace later show at the end of the rail with a dot until they're opened.
- **Icon colours:** App colours (each app its own), Brand (the brand colour), Accent 2 (when the company has set one), Soft (a light tint), Mono (plain), Aurora (a slowly moving violet, blue, cyan and pink gradient, the same in every workspace) and Neon (glowing outlines on dark). Aurora stands still when the device asks for reduced motion.

**The company default:** admins set the order, hidden apps and icon colours everyone starts with in **People → Branding → App rail**. A person's own changes win; **Reset** in Customize apps goes back to the company default. **Back to the default look** in Branding leaves the app rail as it is.

## What stays

- Each app keeps its own layout and menus.
- App icons in the launcher keep their own colours unless the company or the person picks other icon colours (see [Apps in the rail](#apps-in-the-rail)).
- Invoice Ninja's small "Powered by" mark stays on invoices unless the company buys Invoice Ninja's white-label licence. Its "Upgrade" button shows only on its Settings screens.

## Where it's kept

`launcher_data/brand/` in the workspace, served at `https://<any workspace host>/.oss-brand/`. The brand voice (`voice.json`) is kept there too but isn't served; only the workspace's own services read it. It's part of the nightly backup with the rest of the workspace's data.

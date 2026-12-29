/**
 * Routes (ADR 0012 §6, grill M6): the space is in the URL — team `/acme/…`, personal `/p/alex/…`.
 *   /login              email → 6-digit code (Google when the server has it)
 *   /setup              the first administrator of a server without mail, by the link it printed (ADR 0026)
 *   /invite/$token      accept an invite
 *   /oauth/authorize    an application asks for access (ADR 0024)
 *   /                   where to go after sign-in: invites → the last space → the only one → pick / create
 *   /new                create a team (or personal) space
 *   /$space/…, /p/$slug/…   the shell: inbox, m/$module[/<subpath>], people/$id (a profile, W2), settings (Space settings,
 *                            I1), settings/members, settings/tokens (API tokens, ADR 0023), settings/webhooks (ADR 0027), search and you (the phone's tabs, MB1), dev,
 *                            dev/discussion[/$id] (dev builds)
 *
 * The routes of a space only match URLs: what is on screen is the workspace (`workspace.tsx`, ADR 0018 §7) — panes
 * with tabs, the URL being the address of the focused pane; each tab resolves its own address to a screen. Narrower than
 * 768 px the same routes draw the phone's shell (MB1, `mobile/app.tsx`): the URL is the screen on top of its stack.
 *
 * PWA (D44): the manifest and the icons are in `public/`, the service worker (`public/sw.js`) keeps the shell for offline;
 * `pwa.ts` registers it and keeps the browser's install prompt for «Install app».
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createRootRoute, createRoute, createRouter, Outlet, RouterProvider, type AnyRoute } from '@tanstack/react-router';
import { Authorize } from './authorize.tsx';
import { Login } from './login.tsx';
import { Setup } from './setup.tsx';
import { Home, CreateSpaceScreen, InviteScreen } from './spaces.tsx';
import { SpaceShell } from './shell.tsx';
import { applyDevicePrefs } from './theme.tsx';
import { captureInstallPrompt, registerServiceWorker } from './pwa.ts';
import './styles.css';

// the device's last theme and density before the first paint (the account's own apply once it is known)
applyDevicePrefs();
captureInstallPrompt();
registerServiceWorker();

const root = createRootRoute({ component: Outlet });
const login = createRoute({ getParentRoute: () => root, path: '/login', component: Login });
const setup = createRoute({ getParentRoute: () => root, path: '/setup', component: Setup });
const invite = createRoute({ getParentRoute: () => root, path: '/invite/$token', component: InviteScreen });
const authorize = createRoute({ getParentRoute: () => root, path: '/oauth/authorize', component: Authorize });
const home = createRoute({ getParentRoute: () => root, path: '/', component: Home });
const create = createRoute({ getParentRoute: () => root, path: '/new', component: CreateSpaceScreen });

/** A route of the space draws nothing: the focused pane of the workspace shows its address. */
const InPane = () => null;

/** The same screens under both space prefixes. */
function spaceChildren(parent: AnyRoute) {
  return [
    createRoute({ getParentRoute: () => parent, path: '/', component: InPane }),
    createRoute({ getParentRoute: () => parent, path: '/inbox', component: InPane }),
    createRoute({ getParentRoute: () => parent, path: '/search', component: InPane }),
    createRoute({ getParentRoute: () => parent, path: '/you', component: InPane }),
    // A module owns its whole subtree (ADR 0017 §3): `/m/tasks` and `/m/tasks/task/KOL-12?x=1` are one route — the splat
    // also matches the empty rest. `useModulePath()` of a tab reads the tab's address (`workspace.tsx`).
    createRoute({ getParentRoute: () => parent, path: '/m/$module/$', component: InPane }),
    createRoute({ getParentRoute: () => parent, path: '/settings', component: InPane }),
    createRoute({ getParentRoute: () => parent, path: '/settings/members', component: InPane }),
    createRoute({ getParentRoute: () => parent, path: '/settings/tokens', component: InPane }),
    createRoute({ getParentRoute: () => parent, path: '/settings/webhooks', component: InPane }),
    createRoute({ getParentRoute: () => parent, path: '/people/$id', component: InPane }),
    createRoute({ getParentRoute: () => parent, path: '/dev', component: InPane }),
    // dev builds only: the discussion UI of the core on its own (K3, ADR 0018 §2) — hand checks and e2e
    ...(import.meta.env.DEV
      ? [createRoute({ getParentRoute: () => parent, path: '/dev/discussion', component: InPane }), createRoute({ getParentRoute: () => parent, path: '/dev/discussion/$id', component: InPane })]
      : []),
  ];
}
const personal = createRoute({ getParentRoute: () => root, path: '/p/$slug', component: SpaceShell });
const team = createRoute({ getParentRoute: () => root, path: '/$space', component: SpaceShell });

const router = createRouter({
  routeTree: root.addChildren([login, setup, invite, authorize, home, create, personal.addChildren(spaceChildren(personal)), team.addChildren(spaceChildren(team))]),
});
// a notification was clicked while a tab of Koles is open: the worker brings it forward and names the address (public/sw.js)
if ('serviceWorker' in navigator)
  navigator.serviceWorker.addEventListener('message', (e: MessageEvent<{ type?: string; url?: string } | null>) => {
    if (e.data?.type === 'koles:open' && e.data.url?.startsWith('/')) void router.navigate({ href: e.data.url });
  });
declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);

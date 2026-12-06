// Agentlytics website shell: /assistant/* and /plans/*. Session-cookie auth
// (a 401 goes to /pa/login), header with nav + global search, view-as banner,
// onboarding on first sign-in.

import { useEffect, useState } from "react";
import { Toaster } from "sonner";
import { Link, Route, Switch, useLocation } from "wouter";
import { errorText, loginUrl, pa, setViewAs, useApi } from "./lib/api";
import { MeContext, type MeState } from "./lib/me";
import type { Me } from "./lib/types";
import { cn } from "./lib/utils";
import { SearchBox } from "./components/SearchBox";
import { Button, Card } from "./ui";
import HomePage from "./pages/HomePage";
import ProjectsPage from "./pages/ProjectsPage";
import ActionsPage from "./pages/ActionsPage";
import OutboxPage from "./pages/OutboxPage";
import CustomersPage from "./pages/CustomersPage";
import GuidePage from "./pages/GuidePage";
import PlanPage from "./pages/PlanPage";
import SettingsPage from "./pages/SettingsPage";
import PipelinePage from "./pages/PipelinePage";

const NAV = [
  { href: "/assistant", label: "Home" },
  { href: "/assistant/projects", label: "Projects" },
  { href: "/assistant/actions", label: "Actions" },
  { href: "/assistant/pipeline", label: "Pipeline" },
  { href: "/assistant/customers", label: "Customers" },
  { href: "/assistant/outbox", label: "Outbox" },
  { href: "/assistant/settings", label: "Settings" },
];

const THEME_KEY = "pa_theme";

function useTheme() {
  const [light, setLight] = useState(() => {
    try {
      return localStorage.getItem(THEME_KEY) === "light";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(THEME_KEY, light ? "light" : "dark");
    } catch {
      /* not persisted */
    }
    document.body.style.background = light ? "#f7f7f5" : "#141413";
    return () => void (document.body.style.background = "");
  }, [light]);
  return [light, setLight] as const;
}

function Header({ me, light, toggleTheme }: { me: Me; light: boolean; toggleTheme: () => void }) {
  const [path] = useLocation();
  const active = (href: string) => (href === "/assistant" ? path === href : path.startsWith(href));
  // avoid-ai-design-ignore: K3 — the blur is real layering: a sticky nav over scrolling content.
  return (
    <header className="sticky top-0 z-30 border-b border-border bg-background/95 backdrop-blur">
      <div className="mx-auto flex max-w-6xl items-center gap-4 px-4 py-2.5 sm:px-6">
        <Link href="/assistant" className="shrink-0 text-sm font-semibold tracking-tight">
          Agentlytics
        </Link>
        <nav className="hidden items-center gap-1 md:flex">
          {NAV.map((n) => (
            <Link
              key={n.href}
              href={n.href}
              className={cn(
                "rounded-pa px-2.5 py-1.5 text-sm",
                active(n.href) ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {n.label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex min-w-0 flex-1 items-center justify-end gap-2">
          <SearchBox />
          <Button size="sm" variant="quiet" onClick={toggleTheme} aria-label="Toggle light / dark">
            {light ? "Dark" : "Light"}
          </Button>
          <Button
            size="sm"
            variant="quiet"
            className="hidden sm:inline-flex"
            onClick={async () => {
              await fetch("/pa/logout", { method: "POST" });
              setViewAs(null);
              location.href = "/";
            }}
            title={me.user.email}
          >
            Sign out
          </Button>
        </div>
      </div>
      {/* Mobile nav: one scrollable row. */}
      <nav className="flex gap-1 overflow-x-auto px-3 pb-2 md:hidden">
        {NAV.map((n) => (
          <Link
            key={n.href}
            href={n.href}
            className={cn(
              "shrink-0 rounded-pa px-3 py-2 text-sm",
              active(n.href) ? "bg-muted text-foreground" : "text-muted-foreground",
            )}
          >
            {n.label}
          </Link>
        ))}
      </nav>
      {me.viewing_as && (
        <div className="border-t border-border bg-warn-soft px-4 py-2 text-center text-sm text-warn">
          Viewing {me.viewing_as.name || me.viewing_as.email} (read-only).{" "}
          <button
            className="underline"
            onClick={() => {
              setViewAs(null);
              location.reload();
            }}
          >
            Back to your own
          </button>
        </div>
      )}
    </header>
  );
}

function Onboarding({ me }: { me: Me }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  return (
    <main className="mx-auto max-w-2xl px-4 py-16 sm:px-6">
      <h1 className="text-2xl font-semibold tracking-tight">Welcome to Agentlytics</h1>
      <p className="mt-2 text-muted-foreground">Pick a starting point. It only creates empty projects; you can rename or delete them later.</p>
      <div className="mt-8 grid gap-3 sm:grid-cols-2">
        {me.templates.map((t) => (
          <button
            key={t.id}
            disabled={busy !== null}
            onClick={async () => {
              setBusy(t.id);
              try {
                await pa("POST", "/onboarding", { template: t.id });
                location.reload();
              } catch (err) {
                setError(errorText(err));
                setBusy(null);
              }
            }}
            className="rounded-pa border border-border bg-card p-4 text-left hover:border-accent disabled:opacity-60"
          >
            <div className="font-medium">{t.label}</div>
            <div className="mt-1 text-sm text-muted-foreground">{t.projects.length ? t.projects.join(" · ") : "Start empty"}</div>
          </button>
        ))}
      </div>
      {error && <p className="mt-4 text-sm text-warn">{error}</p>}
      <p className="mt-8 text-xs text-muted-foreground">{me.notice}</p>
    </main>
  );
}

export default function PaApp() {
  const { data: me, error } = useApi<Me>("/me");
  const [light, setLight] = useTheme();
  const rootClass = cn("pa", light && "light");

  if (error && error.status !== 401) {
    return (
      <div className={rootClass}>
        <main className="mx-auto max-w-md px-4 py-24">
          <Card className="p-6">
            <p className="text-sm">{error.message}</p>
            <a className="mt-3 inline-block text-sm text-accent underline" href={loginUrl()}>
              Sign in again
            </a>
          </Card>
        </main>
      </div>
    );
  }
  if (!me) return <div className={rootClass} />;

  const state: MeState = { me, readOnly: Boolean(me.viewing_as) };
  return (
    <MeContext.Provider value={state}>
      <div className={rootClass}>
        {!me.onboarded && !me.viewing_as ? (
          <Onboarding me={me} />
        ) : (
          <>
            <Header me={me} light={light} toggleTheme={() => setLight(!light)} />
            <Switch>
              <Route path="/assistant" component={HomePage} />
              <Route path="/assistant/projects" component={ProjectsPage} />
              <Route path="/assistant/projects/:code" component={ProjectsPage} />
              <Route path="/assistant/actions" component={ActionsPage} />
              <Route path="/assistant/pipeline" component={PipelinePage} />
              <Route path="/assistant/customers" component={CustomersPage} />
              <Route path="/assistant/customers/:id/guide" component={GuidePage} />
              <Route path="/assistant/customers/:id" component={CustomersPage} />
              <Route path="/assistant/outbox" component={OutboxPage} />
              <Route path="/assistant/settings" component={SettingsPage} />
              <Route path="/plans/:code" component={PlanPage} />
              <Route>
                <main className="mx-auto max-w-6xl px-4 py-16 text-sm text-muted-foreground sm:px-6">
                  Page not found. <Link href="/assistant" className="text-accent underline">Home</Link>
                </main>
              </Route>
            </Switch>
          </>
        )}
        <Toaster theme={light ? "light" : "dark"} position="bottom-center" />
      </div>
    </MeContext.Provider>
  );
}

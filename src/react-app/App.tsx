import { useState, useEffect, lazy, Suspense } from "react";
import LandingPage from "./components/LandingPage";
import AgentsPage from "./components/AgentsPage";
import CRMPage from "./components/CRMPage";
import SecurityPage from "./components/SecurityPage";
import PianoAgentPage from "./components/piano/PianoAgentPage";
import MathPracticePage from "./components/math/MathPracticePage";
import RequireAuth from "./components/RequireAuth";
import "./App.css";

// Loaded only on /assistant/* and /plans/*, so the marketing pages stay light.
const PaApp = lazy(() => import("./pa/PaApp"));

function App() {
  const [page, setPage] = useState(window.location.pathname);

  useEffect(() => {
    const handleNav = () => setPage(window.location.pathname);
    window.addEventListener("popstate", handleNav);
    return () => window.removeEventListener("popstate", handleNav);
  }, []);

  // Agentlytics website: its own session-cookie login and router (pa/PaApp.tsx).
  if (page === "/assistant" || page.startsWith("/assistant/") || page.startsWith("/plans/")) {
    return (
      <Suspense fallback={null}>
        <PaApp />
      </Suspense>
    );
  }

  if (page === "/agents") {
    return <AgentsPage />;
  }

  if (page === "/security") {
    return <SecurityPage />;
  }

  if (page === "/piano") {
    return <PianoAgentPage />;
  }

  if (page === "/math") {
    return (
      <RequireAuth label="Maths Practice">
        <MathPracticePage />
      </RequireAuth>
    );
  }

  if (page === "/crm") {
    return (
      <RequireAuth label="Voice CRM">
        <CRMPage />
      </RequireAuth>
    );
  }

  if (page === "/dashboard") {
    return (
      <RequireAuth label="Dashboard">
        <CRMPage initialTab="dashboard" />
      </RequireAuth>
    );
  }

  return <LandingPage />;
}

export default App;

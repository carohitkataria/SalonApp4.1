import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@/index.css";
import App from "@/App";
import { setupPwa } from "@/lib/pwaInstall";

// Installable app (desktop shortcut / home screen) + offline page.
setupPwa();

// Perf (item 1a): global data cache. Defaults make each query download once and
// be reused — no re-fetch on window focus / reconnect / component remount. Data
// only refreshes when code explicitly invalidates it after a change (mutation).
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: Infinity,
      gcTime: 30 * 60 * 1000,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      retry: 1,
    },
  },
});

const root = ReactDOM.createRoot(document.getElementById("root"));
root.render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </React.StrictMode>,
);

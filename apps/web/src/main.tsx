import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link, Route, Routes } from "react-router";
import { ReviewerName } from "./components/ReviewerName";
import "./index.css";
import { DocumentDetail } from "./pages/DocumentDetail";
import { DocumentList } from "./pages/DocumentList";

const queryClient = new QueryClient({
  defaultOptions: { queries: { refetchOnWindowFocus: true, staleTime: 1000, retry: 1 } },
});

function App() {
  return (
    <>
      <header className="topbar">
        <div className="container topbar__in">
          <Link to="/" className="wordmark" aria-label="ReDoc, all documents">
            ReDoc
          </Link>
          <ReviewerName />
        </div>
      </header>
      <main>
        <Routes>
          <Route path="/" element={<DocumentList />} />
          <Route path="/documents/:id" element={<DocumentDetail />} />
          <Route
            path="*"
            element={
              <div className="container page">
                <h1>Not found</h1>
                <p className="sub">
                  <Link to="/">Back to documents</Link>
                </p>
              </div>
            }
          />
        </Routes>
      </main>
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);

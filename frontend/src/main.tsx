import React from "react"
import { StrictMode, useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { QueryClientProvider } from "@tanstack/react-query"
import { ReactQueryDevtools } from "@tanstack/react-query-devtools"
import { RouterProvider } from "@tanstack/react-router"
import { ClerkProvider, SignIn, UserButton, useAuth } from "@clerk/react"
import { shadcn } from "@clerk/ui/themes"

import "./index.css"
import { ThemeProvider } from "@/components/theme-provider.tsx"
import { Toaster } from "@/components/ui/sonner"
import { createAppQueryClient } from "@/lib/query-client"
import { router } from "./router"
import { apiFetch, setAccessTokenGetter } from "@/lib/repositories/rest-repositories"

const queryClient = createAppQueryClient()

function ClerkGate() {
  const { isLoaded, isSignedIn, getToken, userId } = useAuth()
  const [access, setAccess] = useState<"loading" | "allowed" | "denied" | "error">("loading")
  useEffect(() => {
    let active = true
    setAccess("loading")
    queryClient.clear()
    if (!isLoaded || !isSignedIn) {
      setAccessTokenGetter(undefined)
      return () => { active = false }
    }
    setAccessTokenGetter(() => getToken())
    apiFetch(`${import.meta.env.VITE_TRACK_B_API_URL ?? ""}/api/one/operator-session`)
      .then(async response => {
        if (!response.ok) throw new Error(`Authentication check failed (${response.status})`)
        return response.json() as Promise<{ authenticated: boolean }>
      })
      .then(result => { if (active) setAccess(result.authenticated ? "allowed" : "denied") })
      .catch(() => { if (active) setAccess("error") })
    return () => { active = false; setAccessTokenGetter(undefined); queryClient.clear() }
  }, [isLoaded, isSignedIn, getToken, userId])
  if (!isLoaded || (isSignedIn && access === "loading")) return <main className="p-8">Loading authentication...</main>
  if (!isSignedIn) return <main className="flex min-h-svh items-center justify-center"><SignIn routing="hash" /></main>
  if (access !== "allowed") return <main className="flex min-h-svh flex-col items-center justify-center gap-4"><p>{access === "denied" ? "This account is not authorized." : "Unable to verify operator access."}</p><UserButton /></main>
  return <RouterProvider router={router} />
}

const clerkEnabled = import.meta.env.VITE_CLERK_AUTH_ENABLED === "true"
const publishableKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY

class ErrorBoundary extends React.Component<{children: React.ReactNode}, {hasError: boolean, error: Error | null}> {
  constructor(props: {children: React.ReactNode}) {
    super(props);
    this.state = { hasError: false, error: null };
  }
  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error };
  }
  render() {
    if (this.state.hasError) {
      return <div style={{padding: 20, color: 'red'}}>
        <h1>Something went wrong.</h1>
        <pre>{this.state.error?.toString()}</pre>
        <pre>{this.state.error?.stack}</pre>
      </div>;
    }
    return this.props.children;
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <ErrorBoundary>
          {clerkEnabled ? publishableKey ? <ClerkProvider publishableKey={publishableKey} appearance={{ theme: shadcn }}><ClerkGate /></ClerkProvider> : <main className="p-8">Clerk authentication is not configured.</main> : <RouterProvider router={router} />}
          <Toaster />
          {import.meta.env.DEV && (
            <ReactQueryDevtools initialIsOpen={false} buttonPosition="bottom-left" />
          )}
        </ErrorBoundary>
      </ThemeProvider>
    </QueryClientProvider>
  </StrictMode>
)

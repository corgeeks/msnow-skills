import { Link, Outlet, createRootRoute } from '@tanstack/react-router';
import { AppSidebar } from '@/components/app-sidebar';
import { ActiveRunsProvider } from '@/lib/active-runs';
import { HealthProvider } from '@/lib/health';
import { MainHealthIndicator } from '@/components/main-health';
import { SidebarInset, SidebarProvider, SidebarTrigger } from '@/components/ui/sidebar';
import { Separator } from '@/components/ui/separator';
import { TooltipProvider } from '@/components/ui/tooltip';

export const Route = createRootRoute({ component: RootLayout, notFoundComponent: NotFound });

function RootLayout() {
  return (
    <ActiveRunsProvider>
    <HealthProvider>
    <TooltipProvider>
      <SidebarProvider>
        <AppSidebar />
        <SidebarInset className="min-w-0 bg-surface-sunken">
          <header className="flex min-h-12 flex-wrap items-center gap-2 border-b px-4 py-1.5">
            <SidebarTrigger className="max-md:size-11" />
            <Separator orientation="vertical" className="h-4" />
            <span className="text-sm text-muted-foreground">Software factory</span>
            <MainHealthIndicator />
          </header>
          <main className="min-w-0 flex-1 p-6"><Outlet /></main>
        </SidebarInset>
      </SidebarProvider>
    </TooltipProvider>
    </HealthProvider>
    </ActiveRunsProvider>
  );
}

function NotFound() {
  return (
    <div className="space-y-2">
      <h1 className="text-2xl font-semibold">Not found</h1>
      <p className="text-muted-foreground">Nothing lives at this address. <Link to="/" className="underline">Back to work items</Link></p>
    </div>
  );
}

import { Link, useRouterState } from '@tanstack/react-router';
import { Factory, FolderKanban, ListTree, Play, ShieldCheck } from 'lucide-react';
import {
  Sidebar, SidebarContent, SidebarGroup, SidebarGroupContent, SidebarHeader,
  SidebarMenu, SidebarMenuBadge, SidebarMenuButton, SidebarMenuItem,
} from '@/components/ui/sidebar';
import { useActiveRuns } from '@/lib/active-runs';
import { classify } from '@/lib/running';

export function AppSidebar() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const { data: runs } = useActiveRuns();
  const runningNow = runs?.filter((r) => classify(r) === 'running').length;
  const running = pathname === '/running';
  const projects = pathname.startsWith('/projects');
  const gates = pathname === '/gates';
  const items = pathname === '/' || pathname.startsWith('/items/') || pathname.startsWith('/runs/');
  return (
    <Sidebar>
      <SidebarHeader>
        <div className="flex items-center gap-2 px-2 py-1 font-semibold"><Factory className="size-4" />Factory</div>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton render={<Link to="/" />} isActive={items}><ListTree />Work items</SidebarMenuButton>
              </SidebarMenuItem>
              <SidebarMenuItem>
                <SidebarMenuButton render={<Link to="/projects" />} isActive={projects}><FolderKanban />Projects</SidebarMenuButton>
              </SidebarMenuItem>
              <SidebarMenuItem>
                <SidebarMenuButton render={<Link to="/running" />} isActive={running}><Play />Running</SidebarMenuButton>
                {runningNow !== undefined && <SidebarMenuBadge data-testid="running-count">{runningNow}</SidebarMenuBadge>}
              </SidebarMenuItem>
              <SidebarMenuItem>
                <SidebarMenuButton render={<Link to="/gates" />} isActive={gates}><ShieldCheck />Gates</SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
    </Sidebar>
  );
}

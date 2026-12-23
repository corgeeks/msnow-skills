import { Link, useRouterState } from '@tanstack/react-router';
import { Factory, FolderGit2, FolderKanban, ListTree, Play, ShieldCheck } from 'lucide-react';
import {
  Sidebar, SidebarContent, SidebarGroup, SidebarGroupContent, SidebarHeader,
  SidebarMenu, SidebarMenuBadge, SidebarMenuButton, SidebarMenuItem,
} from '@/components/ui/sidebar';
import { useAttention } from '@/components/main-health';
import { TONE } from '@/components/status-badge';
import { useActiveRuns } from '@/lib/active-runs';
import { needAttention } from '@/lib/repositories';
import { classify } from '@/lib/running';

export function AppSidebar() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const { data: runs } = useActiveRuns();
  const runningNow = runs?.filter((r) => classify(r) === 'running').length;
  const running = pathname === '/running';
  const projects = pathname.startsWith('/projects');
  const gates = pathname === '/gates';
  const repositories = pathname === '/repositories';
  const attention = useAttention()?.attention;
  const items = pathname === '/' || pathname.startsWith('/items/') || pathname.startsWith('/runs/');
  return (
    <Sidebar>
      <SidebarHeader>
        <div className="flex items-center gap-2 px-2 py-1 font-semibold"><Factory className="size-4" />Factory</div>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupContent>
            <nav aria-label="Main"><SidebarMenu>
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
              <SidebarMenuItem>
                <SidebarMenuButton render={<Link to="/repositories" aria-label={attention ? `Repositories, ${needAttention(attention)}` : undefined} />} isActive={repositories}><FolderGit2 />Repositories</SidebarMenuButton>
                {!!attention && <SidebarMenuBadge aria-hidden className={`${TONE.abnormal} text-white!`}>{needAttention(attention)}</SidebarMenuBadge>}
              </SidebarMenuItem>
            </SidebarMenu></nav>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
    </Sidebar>
  );
}

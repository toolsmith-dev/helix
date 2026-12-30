import { useCallback, useRef, useState } from 'react';
import { Lightbox } from '../components/Lightbox';
import { AgentConstellationHero } from '../components/landing/AgentConstellationHero';
import { AgentPresetShowcase } from '../components/landing/AgentPresetShowcase';
import { CapabilitiesAndGuidesSection } from '../components/landing/CapabilitiesAndGuidesSection';
import { CaptainCommandSection } from '../components/landing/CaptainCommandSection';
import { ConnectorsShowcaseSection } from '../components/landing/ConnectorsShowcaseSection';
import {
  DemoCinemaSection,
  type DemoCinemaHandle,
} from '../components/landing/DemoCinemaSection';
import { ModesAndMissionControlSection } from '../components/landing/ModesAndMissionControlSection';
import { QuickstartFaqAndFinalCta } from '../components/landing/QuickstartFaqAndFinalCta';
import { RemoteMobileShowcase } from '../components/landing/RemoteMobileShowcase';
import { ScrollProgressBar } from '../components/landing/ScrollProgressBar';
import { TeamworkScrollStage } from '../components/landing/TeamworkScrollStage';
import { WorkflowsAndApiSection } from '../components/landing/WorkflowsAndApiSection';
import { withBase } from '../lib/media';

interface LandingPageProps {
  onNavigate?: (path: string) => void;
}

interface LightboxPreview {
  src: string;
  alt: string;
  caption: string;
}

export function LandingPage({ onNavigate }: LandingPageProps) {
  const [lightbox, setLightbox] = useState<LightboxPreview | null>(null);
  const demoCinemaRef = useRef<DemoCinemaHandle>(null);

  const handleWatchPromo = useCallback(() => {
    demoCinemaRef.current?.focusAndPlayPromo();
  }, []);

  return (
    <main className="relative overflow-x-clip bg-[#050811]">
      <ScrollProgressBar />

      {/* 1. Interactive Orbital ACP Constellation -> Collapse into Helix Workspace */}
      <AgentConstellationHero
        onNavigate={onNavigate}
        onWatchPromo={handleWatchPromo}
        onInspectWorkspace={() =>
          setLightbox({
            src: withBase('media/shot-getting-started-workspace.png'),
            alt: 'Helix main desktop workspace in Tron Grid theme',
            caption:
              'Helix Desktop Workspace: unified ACP chat, project sidebar, git worktree badge, and live stats bar.',
          })
        }
      />

      {/* 2. Flagship Pillar 1: Workspace & Project Captains + Zero-Token Conditional Wakeups */}
      <CaptainCommandSection onNavigate={onNavigate} />

      {/* 3. Flagship Pillar 2: Simple & Advanced Mode + Mission Control Kanban Board */}
      <ModesAndMissionControlSection onNavigate={onNavigate} />

      {/* 4. Flagship Pillar 3: Telegram & Messaging Connectors */}
      <ConnectorsShowcaseSection onNavigate={onNavigate} />

      {/* 5. Bring Every Agent (Tilted Agent Tiles + Live /model & /effort Hot-Swap Simulator) */}
      <AgentPresetShowcase onNavigate={onNavigate} />

      {/* 3. Scroll-Scrubbed Multi-Model Agent Teamwork & Distributed Fleet Relay */}
      <TeamworkScrollStage
        onNavigate={onNavigate}
        onInspectDag={() =>
          setLightbox({
            src: withBase('media/shot-teamwork-drawer-dag.png'),
            alt: 'Helix Agent Teamwork Execution Graph (DAG)',
            caption:
              'Redesigned Agent Teamwork Execution Graph (DAG) running parallel git worktrees and stage handoffs.',
          })
        }
      />

      {/* 3b. Declarative Helix Workflows, Durable Human Approval Gates & Webhooks / OpenAPI 3.1 */}
      <WorkflowsAndApiSection onNavigate={onNavigate} />

      {/* 4. Scroll-Parallax Remote Headless Server & Mobile PWA Fan */}
      <RemoteMobileShowcase
        onNavigate={onNavigate}
        onInspectMobile={() =>
          setLightbox({
            src: withBase('media/shot-mobile-pwa-chat.png'),
            alt: 'Helix Mobile PWA live streaming chat',
            caption:
              'Helix Mobile PWA: sticky mobile header, streaming Thinking blocks, compact composer, and touch terminal keybar.',
          })
        }
        onInspectBackends={() =>
          setLightbox({
            src: withBase('media/shot-backends-remote-access.png'),
            alt: 'Helix Backends & Paired Devices with QR code pairing',
            caption:
              'Embedded Remote Access and standalone helix-server with one-click & QR device pairing.',
          })
        }
      />

      {/* 5. Launch Promo Cinema with Interactive Chapters + 3 Architecture Pillar Video Demos */}
      <DemoCinemaSection ref={demoCinemaRef} onNavigate={onNavigate} />

      {/* 6. Complete Harness Mouse-Spotlight Bento + Live Helix Theme Preview + Docs Guides */}
      <CapabilitiesAndGuidesSection onNavigate={onNavigate} />

      {/* 7. Quickstart OS Installer + FAQ Accordion + Final Kinetic CTA */}
      <QuickstartFaqAndFinalCta onNavigate={onNavigate} />

      {lightbox && (
        <Lightbox
          src={lightbox.src}
          alt={lightbox.alt}
          caption={lightbox.caption}
          onClose={() => setLightbox(null)}
        />
      )}
    </main>
  );
}

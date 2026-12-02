'use client';

import * as React from 'react';
import { AnimatePresence, motion } from 'motion/react';
import type { FoundationSectionId } from '@/types/design-system';
import { AppShell } from '@/components/layout/AppShell';
import { OverviewSection } from '@/components/sections/OverviewSection';
import { TokensSection } from '@/components/sections/TokensSection';
import { ComponentsSection } from '@/components/sections/ComponentsSection';
import { FormsSection } from '@/components/sections/FormsSection';

export function FlowPilotFoundation() {
  const [activeSection, setActiveSection] =
    React.useState<FoundationSectionId>('overview');

  const handleSelectSection = (section: FoundationSectionId) => {
    setActiveSection(section);
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  return (
    <AppShell
      activeSection={activeSection}
      onSelectSection={handleSelectSection}
    >
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={activeSection}
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -4 }}
          transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
        >
          {activeSection === 'overview' && (
            <OverviewSection onNavigate={handleSelectSection} />
          )}
          {activeSection === 'tokens' && <TokensSection />}
          {activeSection === 'components' && <ComponentsSection />}
          {activeSection === 'forms' && <FormsSection />}
        </motion.div>
      </AnimatePresence>
    </AppShell>
  );
}

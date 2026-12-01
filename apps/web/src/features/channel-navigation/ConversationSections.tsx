import { useEffect, useId, useState, type ReactNode } from 'react';
import {
  CaretDownIcon, CaretRightIcon, ChatCircleIcon, ChatsCircleIcon, ChatUnreadIcon, DotsThreeIcon,
  Filter2Icon, FolderSimpleIcon, HashIcon, PlusIcon, UserCircleIcon,
} from '../../design-system/icons';
import { IconButton } from '../../design-system/ui/IconButton';
import { NavigationSectionHeading } from '../../design-system/ui/NavigationSection';
import {
  MenuIcon, MenuItem, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuRoot, MenuSeparator,
  MenuSubmenu, MenuSubmenuPopup, MenuSubmenuTrigger, MenuTrigger,
} from '../../design-system/ui/Menu';
import { readView, subscribeView, writeView } from '../../shared/view-state';
import styles from './ConversationSections.module.css';

type Setting = 'collapsed' | 'unreads';
type Preferences = Record<Setting, string[]>;

const preferenceKey = 'conversation-sections';
function readPreferences(scope: string): Preferences {
  const saved = readView<Preferences | null>(scope, preferenceKey, null);
  return Array.isArray(saved?.collapsed) && Array.isArray(saved?.unreads)
    ? saved : { collapsed: [], unreads: [] };
}

export function useConversationSections(scope: string) {
  const [preferences, setPreferences] = useState(() => readPreferences(scope));
  useEffect(() => {
    const refresh = () => setPreferences(readPreferences(scope));
    return subscribeView(scope, refresh, preferenceKey);
  }, [scope]);
  function change(section: string, setting: Setting, enabled: boolean) {
    const previous = preferences[setting];
    if (previous.includes(section) === enabled) return;
    const next = { ...preferences, [setting]: enabled ? [...previous, section] : previous.filter(s => s !== section) };
    setPreferences(next);
    writeView(scope, preferenceKey, next);
  }
  return { ...preferences, change };
}

export function ConversationSection({ id, title, icon, view, add, actions, children }: {
  id: string;
  title: string;
  icon?: ReactNode;
  view: ReturnType<typeof useConversationSections>;
  add?: { label: string; run: () => void };
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const rows = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  const collapsed = view.collapsed.includes(id);
  const unreadOnly = view.unreads.includes(id);
  return (
    <section data-buzz-ui="" className="navigation-section" data-sidebar-section={id} aria-label={title}>
      <NavigationSectionHeading disclosure revealActions="overlay" actions={<>
        <MenuRoot open={menuOpen} onOpenChange={setMenuOpen}>
          <MenuTrigger render={<IconButton size="compact" aria-label={`More actions for ${title}`}
            icon={<DotsThreeIcon size={15} strokeWidth={2.5} />} />} />
          <MenuPopup align="end" aria-label={`More actions for ${title}`}>
            <MenuSubmenu>
              <MenuSubmenuTrigger><MenuIcon><Filter2Icon size={14} /></MenuIcon>Filter</MenuSubmenuTrigger>
              <MenuSubmenuPopup aria-label={`Filter ${title}`} finalFocus={false}>
                <MenuRadioGroup value={unreadOnly ? 'unreads' : 'all'} onValueChange={value => {
                  view.change(id, 'unreads', value === 'unreads');
                  setMenuOpen(false);
                }}>
                  <MenuRadioItem value="all"><MenuIcon><ChatsCircleIcon size={14} /></MenuIcon>All</MenuRadioItem>
                  <MenuRadioItem value="unreads"><MenuIcon><ChatUnreadIcon size={14} /></MenuIcon>Unreads</MenuRadioItem>
                </MenuRadioGroup>
              </MenuSubmenuPopup>
            </MenuSubmenu>
            {actions}
          </MenuPopup>
        </MenuRoot>
        {add && <IconButton hint="familiar" size="compact" aria-label={add.label} title={add.label}
          onClick={add.run} icon={<PlusIcon size={15} strokeWidth={2.5} />} />}
      </>}>
        <button type="button" className={styles.sectionToggle} aria-expanded={!collapsed} aria-controls={rows}
          onClick={() => view.change(id, 'collapsed', !collapsed)}>
          <span className={styles.chevron} aria-hidden="true">
            {collapsed ? <CaretRightIcon size={12} /> : <CaretDownIcon size={12} />}
          </span>
          {icon ? <span className={styles.sectionIcon} aria-hidden="true">{icon}</span> : null}
          <span className={styles.title}>{title}</span>
        </button>
      </NavigationSectionHeading>
      <div id={rows} hidden={collapsed} className="navigation-section-rows">{!collapsed && children}</div>
    </section>
  );
}

export function SidebarNewOptions({ onNewChat, onNewChannel, onNewDm, onNewWorkspace }: {
  onNewChat: () => void; onNewChannel: () => void; onNewDm: () => void; onNewWorkspace: () => void;
}) {
  return <div data-sidebar-floating-action="" className={styles.floating}>
    <MenuRoot>
      <MenuTrigger render={<IconButton aria-label="New options" title="New options" shape="round" size="md"
        icon={<PlusIcon size={18} strokeWidth={2.5} />} />} />
      <MenuPopup side="top" align="start">
        <MenuItem onClick={onNewChat}><MenuIcon><ChatCircleIcon size={16} /></MenuIcon>New chat</MenuItem>
        <MenuItem onClick={onNewChannel}><MenuIcon><HashIcon size={16} /></MenuIcon>New channel</MenuItem>
        <MenuItem onClick={onNewDm}><MenuIcon><UserCircleIcon size={16} /></MenuIcon>New DM</MenuItem>
        <MenuSeparator />
        <MenuItem onClick={onNewWorkspace}><MenuIcon><FolderSimpleIcon size={16} /></MenuIcon>New workspace</MenuItem>
      </MenuPopup>
    </MenuRoot>
  </div>;
}

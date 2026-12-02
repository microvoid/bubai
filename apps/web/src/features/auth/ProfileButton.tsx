import type { RefObject } from 'react';
import {
  CheckIcon,
  FolderSimpleIcon,
  GearIcon,
  MonitorIcon,
  MoonIcon,
  PencilSimpleIcon,
  PlusIcon,
  SignOutIcon,
  SunIcon,
  UsersIcon,
} from '../../design-system/icons/index';
import { Avatar } from '../../design-system/ui/Avatar';
import {
  MenuIcon,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRoot,
  MenuSeparator,
  MenuSubmenu,
  MenuSubmenuPopup,
  MenuSubmenuTrigger,
  MenuTrigger,
} from '../../design-system/ui/Menu';
import type { ColorModePreference } from '../../shared/theme/service';
import type { AuthOrgSummary, AuthUserSummary } from './AuthContext';
import { resolveDisplayName } from './auth-client';
import styles from './ProfileButton.module.css';

const COLOR_MODES: Array<{ value: ColorModePreference; label: string; Icon: typeof SunIcon }> = [
  { value: 'light', label: 'Light', Icon: SunIcon },
  { value: 'dark', label: 'Dark', Icon: MoonIcon },
  { value: 'system', label: 'System', Icon: MonitorIcon },
];

export interface ProfileButtonProps {
  user: AuthUserSummary | null;
  fallbackName: string;
  fallbackAvatarUrl?: string;
  organizations: readonly AuthOrgSummary[];
  activeOrg: AuthOrgSummary | null;
  colorMode: ColorModePreference;
  onColorModeChange: (mode: ColorModePreference) => void;
  onSwitchOrg: (orgId: string) => void;
  onOpenCreateOrg: () => void;
  onOpenCommunityMembers: () => void;
  onOpenProfileSettings: () => void;
  onOpenSettings: () => void;
  settingsTrigger: RefObject<HTMLButtonElement | null>;
  onSignOut: () => void;
}

/**
 * Single dock profile menu at bottom-left of the rail, integrating
 * Workspace switching, community members, settings, appearance, and sign-out.
 */
export function ProfileButton({
  user,
  fallbackName,
  fallbackAvatarUrl,
  organizations,
  activeOrg,
  colorMode,
  onColorModeChange,
  onSwitchOrg,
  onOpenCreateOrg,
  onOpenCommunityMembers,
  onOpenProfileSettings,
  onOpenSettings,
  settingsTrigger,
  onSignOut,
}: ProfileButtonProps) {
  const displayName = user
    ? resolveDisplayName(user.name, user.email, fallbackName)
    : fallbackName;
  const displayEmail = user?.email || '';
  const avatarUrl = user?.image || fallbackAvatarUrl;
  const workspaceName = activeOrg?.name || 'Workspace';
  const activeMode = COLOR_MODES.find((m) => m.value === colorMode) || COLOR_MODES[2]!;
  const ActiveModeIcon = activeMode.Icon;

  return (
    <MenuRoot>
      <MenuTrigger render={
        <button ref={settingsTrigger} type="button" className={styles.dockButton} data-profile-trigger=""
          aria-label="Your profile" title={displayName}>
          <Avatar src={avatarUrl} alt="" fallback={displayName} size="compact" statusBadge="online" />
        </button>
      } />
      <MenuPopup side="right" align="end" sideOffset={6} data-profile-menu="">
        <div className={styles.profileHeader}>
          <div className={styles.profileAvatar}>
            <Avatar
              src={avatarUrl}
              alt={displayName}
              fallback={displayName}
              size="large"
              statusBadge="online"
            />
          </div>
          <div className={styles.profileDetails}>
            <p className={styles.profileName}>{displayName}</p>
            {displayEmail && <p className={styles.profileEmail}>{displayEmail}</p>}
          </div>
        </div>

        <MenuSeparator />

        <MenuSubmenu>
          <MenuSubmenuTrigger data-workspace-switcher="">
            <MenuIcon>
              <FolderSimpleIcon size={16} />
            </MenuIcon>
            工作区：{workspaceName}
          </MenuSubmenuTrigger>
          <MenuSubmenuPopup aria-label="Workspaces">
            {organizations.map(org => (
              <MenuItem key={org.id} data-profile-org-id={org.id} onClick={() => onSwitchOrg(org.id)}>
                <MenuIcon>{activeOrg?.id === org.id ? <CheckIcon size={16} /> : null}</MenuIcon>
                {org.name}
              </MenuItem>
            ))}
            {!user && <MenuItem disabled>Local workspace</MenuItem>}
            {user && (
              <>
                <MenuSeparator />
                <MenuItem data-profile-action="create-community" onClick={onOpenCreateOrg}>
                  <MenuIcon><PlusIcon size={16} /></MenuIcon>新建工作区…
                </MenuItem>
              </>
            )}
          </MenuSubmenuPopup>
        </MenuSubmenu>

        {user && activeOrg && (
          <MenuItem data-profile-action="open-community-members" onClick={onOpenCommunityMembers}>
            <MenuIcon><UsersIcon size={16} /></MenuIcon>成员与邀请…
          </MenuItem>
        )}

        <MenuSeparator />

        <MenuItem onClick={onOpenSettings} data-profile-action="settings">
          <MenuIcon><GearIcon size={16} /></MenuIcon>Settings
        </MenuItem>
        <MenuSubmenu>
          <MenuSubmenuTrigger data-profile-action="appearance-menu">
            <MenuIcon>
              <ActiveModeIcon size={16} />
            </MenuIcon>
            外观：{activeMode.label}
          </MenuSubmenuTrigger>
          <MenuSubmenuPopup>
            <MenuRadioGroup
              value={colorMode}
              onValueChange={(value) => onColorModeChange(value as ColorModePreference)}
            >
              {COLOR_MODES.map(({ value, label, Icon }) => (
                <MenuRadioItem key={value} value={value}>
                  <MenuIcon>
                    <Icon size={14} />
                  </MenuIcon>
                  {label}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuSubmenuPopup>
        </MenuSubmenu>

        {user && (
          <MenuItem
            data-profile-action="open-profile-settings"
            onClick={onOpenProfileSettings}
          >
            <MenuIcon>
              <PencilSimpleIcon size={16} />
            </MenuIcon>
            个人资料设置…
          </MenuItem>
        )}

        {user && (
          <>
            <MenuSeparator />
            <MenuItem
              tone="danger"
              data-profile-action="sign-out"
              onClick={onSignOut}
            >
              <MenuIcon>
                <SignOutIcon size={16} />
              </MenuIcon>
              退出登录
            </MenuItem>
          </>
        )}
      </MenuPopup>
    </MenuRoot>
  );
}

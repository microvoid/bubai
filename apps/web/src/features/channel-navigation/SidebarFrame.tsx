import { SidebarNavigation } from "../../design-system/ui/SidebarNavigation";
import type { ReactNode } from "react";
import { Panel } from "../../design-system/ui/Panel";
import styles from "./SidebarFrame.module.css";

/** Shared sidebar surface with a scrollable list between the header and footer. */
export function SidebarFrame({
  as = "aside",
  label,
  busy,
  launchPending,
  children,
  header,
  footer,
  panelId,
}: {
  as?: "aside" | "div";
  label: string;
  header?: ReactNode;
  /** Sits below the scrollport and follows it in tab order. */
  footer?: ReactNode;
  panelId?: string | undefined;
  busy?: boolean | undefined;
  launchPending?: "required" | "settling" | undefined;
  children?: ReactNode;
}) {
  return (
    <Panel
      as={as}
      aria-label={as === "aside" ? label : undefined}
      aria-busy={busy}
      data-buzz-launch-pending={launchPending}
    >
      <div className={styles.sidebar}>
        <SidebarNavigation>
          {header && <div className={styles.sidebarFilter}>{header}</div>}
          <div
            className={styles.sidebarBody}
            id={panelId}
            {...(panelId
              ? { role: "tabpanel", "aria-labelledby": `${panelId}-tab` }
              : {})}
          >
            <div className={styles.channelListFrame}>
              <div className={styles.channelList} data-sidebar-scrollport="">
                <div className={styles.channelListContent}>{children}</div>
              </div>
            </div>
          </div>
        </SidebarNavigation>
        {footer}
      </div>
    </Panel>
  );
}

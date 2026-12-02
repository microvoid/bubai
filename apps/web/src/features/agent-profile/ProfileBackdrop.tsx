import type { ReactNode } from 'react';
import styles from './ProfileHero.module.css';

/** Decorative blurred avatar backdrop matching Buzz ProfileBackdrop. */
export function ProfileBackdrop({
  src,
  children,
}: {
  src: string | null | undefined;
  children?: ReactNode;
}) {
  if (!src && !children) return null;
  return (
    <div className={styles.avatarBackdrop} aria-hidden="true">
      <div
        className={styles.avatarBackdropImage}
        style={
          children || !src
            ? undefined
            : { backgroundImage: `url(${JSON.stringify(src)})` }
        }
      >
        {children}
      </div>
    </div>
  );
}

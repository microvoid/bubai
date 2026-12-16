/**
 * MDX globals registry — components available inside MDX without `import`.
 * Wired via `<Content components={components} />` in `[...slug].astro`.
 * Add new components here as you build (or install) them.
 */

import { AnimatedBeamDiagram } from "./components/ui/animated-beam-diagram";
import { Aside } from "./components/ui/aside";
import Render from "./components/Render.astro";
import { Card } from "./components/ui/card";
import { CardGrid } from "./components/ui/card-grid";
import { HeroVideoDialog } from "./components/ui/hero-video-dialog";
import { PackageManagers } from "./components/ui/package-managers";
import { Step, Steps } from "./components/ui/steps";
import { Tabs, TabItem } from "./components/ui/tabs";

export const components = {
  AnimatedBeamDiagram,
  Aside,
  Card,
  CardGrid,
  HeroVideoDialog,
  PackageManagers,
  Render,
  Step,
  Steps,
  TabItem,
  Tabs,
};

import { memo } from 'react';
import { Image } from 'react-native';

const LOGO_SOURCE = require('../../assets/splash-icon.png');

export const BubaiLogo = memo(function BubaiLogo({ size }: { size: number }) {
  return (
    <Image
      accessible={false}
      source={LOGO_SOURCE}
      resizeMode="contain"
      style={{ width: size, height: size }}
    />
  );
});

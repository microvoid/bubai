import { Image } from 'react-native';

export function BubaiLogo({ size }: { size: number }) {
  return (
    <Image
      accessible={false}
      source={require('../../assets/splash-icon.png')}
      resizeMode="contain"
      style={{ width: size, height: size }}
    />
  );
}

import { useEffect, useState } from 'react';

// Telefonda tam ekran sohbet ekranın görünen kısmına (klavye açıkken klavyenin üstüne) oturur.
// Klavye açılınca bazı tarayıcılar sayfayı değil sadece görünen alanı küçültür; visualViewport bunu verir.
export function useVisualViewport(active: boolean) {
  const [box, setBox] = useState<{ height: number; top: number } | null>(null);

  useEffect(() => {
    const vv = window.visualViewport;
    if (!active || !vv) return undefined;
    const update = () => setBox({ height: vv.height, top: vv.offsetTop });
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, [active]);

  return active ? box : null;
}

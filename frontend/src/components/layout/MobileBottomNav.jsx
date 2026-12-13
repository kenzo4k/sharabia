import * as React from 'react';
import { NavLink } from 'react-router-dom';
import { Home, Store, ShoppingCart, User, LayoutDashboard, Download } from 'lucide-react';
import { useCart } from '@/context/CartContext';
import { useAuth } from '@/context/AuthContext';

/**
 * Fixed bottom navigation shown on mobile only (md:hidden) — gives the
 * storefront the thumb-friendly, tab-bar feel of a native Android app.
 * Includes an "Install app" action when the browser offers PWA installation.
 */
export default function MobileBottomNav() {
  const { cartCount } = useCart();
  const { user, isAdmin } = useAuth();
  const [installPrompt, setInstallPrompt] = React.useState(null);

  React.useEffect(() => {
    const onPrompt = (e) => {
      e.preventDefault();
      setInstallPrompt(e);
    };
    const onInstalled = () => setInstallPrompt(null);
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  const handleInstall = async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice;
    setInstallPrompt(null);
  };

  const links = [
    { to: '/', label: 'الرئيسية', icon: Home, end: true },
    { to: '/shop', label: 'المتجر', icon: Store },
    { to: '/cart', label: 'السلة', icon: ShoppingCart, badge: cartCount },
    isAdmin
      ? { to: '/admin', label: 'التحكم', icon: LayoutDashboard }
      : { to: user ? '/profile' : '/login', label: 'حسابي', icon: User }
  ];

  const itemClass = ({ isActive }) =>
    `flex flex-col items-center justify-center gap-0.5 flex-1 py-2 text-[10px] font-bold transition-colors ${
      isActive ? 'text-secondary' : 'text-text-secondary'
    }`;

  return (
    <nav
      aria-label="التنقل السفلي"
      className="fixed bottom-0 inset-x-0 z-50 md:hidden bg-white/95 backdrop-blur border-t border-border-subtle pb-safe shadow-[0_-2px_16px_rgba(0,0,0,0.08)]"
    >
      <div className="flex items-stretch max-w-lg mx-auto px-2">
        {links.map(({ to, label, icon: Icon, end, badge }) => (
          <NavLink key={to} to={to} end={end} className={itemClass} aria-label={label}>
            <span className="relative">
              <Icon className="h-[22px] w-[22px]" />
              {badge > 0 && (
                <span className="absolute -top-1.5 -left-2.5 min-w-[18px] h-[18px] px-1 rounded-full bg-secondary text-white text-[10px] font-extrabold flex items-center justify-center">
                  {badge}
                </span>
              )}
            </span>
            {label}
          </NavLink>
        ))}

        {installPrompt && (
          <button
            type="button"
            onClick={handleInstall}
            className="flex flex-col items-center justify-center gap-0.5 flex-1 py-2 text-[10px] font-bold text-secondary cursor-pointer"
            aria-label="تثبيت التطبيق"
          >
            <Download className="h-[22px] w-[22px]" />
            تثبيت التطبيق
          </button>
        )}
      </div>
    </nav>
  );
}

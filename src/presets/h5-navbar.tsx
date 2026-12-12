import { View, Text } from '@tarojs/components';
import Taro, { useDidShow, usePageScroll } from '@tarojs/taro';
import { useState, useEffect, useCallback } from 'react';
import { useResolvedTheme } from '@/store/theme-store';
import { IS_H5_ENV } from './env';

interface NavConfig {
  navigationBarTitleText?: string;
  navigationBarBackgroundColor?: string;
  navigationBarTextStyle?: 'black' | 'white';
  navigationStyle?: 'default' | 'custom';
  transparentTitle?: 'none' | 'always' | 'auto';
}

enum LeftIcon {
  Back = 'back',
  Home = 'home',
  None = 'none',
}

interface NavState {
  title: string;
  bgColor: string;
  textStyle: 'black' | 'white';
  navStyle: 'default' | 'custom';
  transparent: 'none' | 'always' | 'auto';
  leftIcon: LeftIcon;
}

const DEFAULT_NAV_STATE: NavState = {
  title: '',
  bgColor: 'var(--card, #ffffff)',
  textStyle: 'black',
  navStyle: 'default',
  transparent: 'none',
  leftIcon: LeftIcon.None,
};

const getGlobalWindowConfig = (): Partial<NavConfig> => {
  const app = Taro.getApp();
  return app?.config?.window || {};
};

const getTabBarPages = (): Set<string> => {
  const tabBar = Taro.getApp()?.config?.tabBar;
  return new Set(
    tabBar?.list?.map((item: { pagePath: string }) => item.pagePath) || [],
  );
};

const getHomePage = (): string => {
  const app = Taro.getApp();
  return app?.config?.pages?.[0] || 'pages/index/index';
};

const cleanPath = (path: string): string => path.replace(/^\//, '');

const computeLeftIcon = (
  route: string,
  tabBarPages: Set<string>,
  historyLength: number,
  homePage: string,
): LeftIcon => {
  if (!route) return LeftIcon.None;

  const cleanRoute = cleanPath(route);
  const cleanHomePage = cleanPath(homePage);
  const isHomePage = cleanRoute === cleanHomePage;
  const isTabBarPage =
    tabBarPages.has(cleanRoute) || tabBarPages.has(`/${cleanRoute}`);
  const hasHistory = historyLength > 1;

  if (isTabBarPage || isHomePage) return LeftIcon.None;
  if (hasHistory) return LeftIcon.Back;
  return LeftIcon.Home;
};

export const H5NavBar = () => {
  const resolvedTheme = useResolvedTheme();
  const [navState, setNavState] = useState<NavState>(DEFAULT_NAV_STATE);
  const [scrollOpacity, setScrollOpacity] = useState(0);

  const updateNavState = useCallback(() => {
    const pages = Taro.getCurrentPages();
    if (pages.length === 0) return;

    const currentPage = pages[pages.length - 1];
    const route = currentPage?.route || '';
    if (!route) return;

    const pageConfig: NavConfig = (currentPage as any)?.config || {};
    const globalConfig = getGlobalWindowConfig();
    const tabBarPages = getTabBarPages();
    const homePage = getHomePage();

    const cleanRoute = cleanPath(route);
    const cleanHomePage = cleanPath(homePage);

    const rawBg =
      pageConfig.navigationBarBackgroundColor ||
      globalConfig.navigationBarBackgroundColor ||
      '';
    const rawTextStyle =
      pageConfig.navigationBarTextStyle || globalConfig.navigationBarTextStyle || '';
    setNavState({
      title:
        document.title ||
        pageConfig.navigationBarTitleText ||
        globalConfig.navigationBarTitleText ||
        '',
      bgColor: rawBg && !rawBg.startsWith('@') ? rawBg : 'var(--card, #ffffff)',
      textStyle:
        rawTextStyle === 'white' || rawTextStyle === 'black'
          ? rawTextStyle
          : resolvedTheme === 'dark'
            ? 'white'
            : 'black',
      navStyle:
        pageConfig.navigationStyle || globalConfig.navigationStyle || 'default',
      transparent:
        pageConfig.transparentTitle || globalConfig.transparentTitle || 'none',
      leftIcon: computeLeftIcon(cleanRoute, tabBarPages, pages.length, cleanHomePage),
    });
  }, [resolvedTheme]);

  useDidShow(() => {
    updateNavState();
  });

  usePageScroll(({ scrollTop }) => {
    if (navState.transparent === 'auto') {
      setScrollOpacity(Math.min(scrollTop / 100, 1));
    }
  });

  useEffect(() => {
    if (!IS_H5_ENV) return;

    let timer: NodeJS.Timeout | null = null;
    const observer = new MutationObserver(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        updateNavState();
      }, 50);
    });

    observer.observe(document.head, {
      subtree: true,
      childList: true,
      characterData: true,
    });

    updateNavState();

    return () => {
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, [updateNavState]);

  const shouldRender = IS_H5_ENV && navState.navStyle !== 'custom';

  useEffect(() => {
    if (!IS_H5_ENV) return;
    if (shouldRender) {
      document.body.classList.add('h5-navbar-visible');
    } else {
      document.body.classList.remove('h5-navbar-visible');
    }
  }, [shouldRender]);

  if (!shouldRender) {
    return <></>;
  }

  // token 底色时文字/图标走 --foreground 自动跟随主题；自定义底色才按 textStyle 明暗选
  const isTokenBg = navState.bgColor.startsWith('var(');
  const iconColor = isTokenBg
    ? 'var(--foreground, #0f172a)'
    : navState.textStyle === 'white'
      ? 'var(--primary-foreground, #ffffff)'
      : 'var(--foreground, #0f172a)';
  const textColorClass = isTokenBg
    ? 'text-foreground'
    : navState.textStyle === 'white'
      ? 'text-primary-foreground'
      : 'text-foreground';

  const getBgStyle = () => {
    if (navState.transparent === 'always') {
      return { backgroundColor: 'transparent' };
    }
    if (navState.transparent === 'auto') {
      return { backgroundColor: navState.bgColor, opacity: scrollOpacity };
    }
    return { backgroundColor: navState.bgColor };
  };

  const handleBack = () => Taro.navigateBack();
  const handleGoHome = () => {
    const homePage = getHomePage();
    Taro.reLaunch({ url: `/${homePage}` });
  };

  return (
    <>
      <View
        className="fixed top-0 left-0 right-0 h-11 flex items-center justify-center z-1000"
        style={getBgStyle()}
      >
        {navState.leftIcon === LeftIcon.Back && (
          <View
            className="absolute left-2 top-1/2 -translate-y-1/2 p-1 flex items-center justify-center"
            onClick={handleBack}
          >
            <View className="i-lucide-chevron-left w-6 h-6" style={{ color: iconColor }} />
          </View>
        )}
        {navState.leftIcon === LeftIcon.Home && (
          <View
            className="absolute left-2 top-1/2 -translate-y-1/2 p-1 flex items-center justify-center"
            onClick={handleGoHome}
          >
            <View className="i-lucide-house w-6 h-6" style={{ color: iconColor }} />
          </View>
        )}
        <Text
          className={`text-base font-medium max-w-3/5 truncate ${textColorClass}`}
        >
          {navState.title}
        </Text>
      </View>
      <View className="h-11 shrink-0" />
    </>
  );
};

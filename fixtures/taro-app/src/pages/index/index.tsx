import { useEffect, useState, useCallback } from 'react';
import { View, Text, Button, Input } from '@tarojs/components';
import Taro from '@tarojs/taro';
import ItemCard, { WorkItem } from '../../components/ItemCard';
import { ENABLE_PROBE, computeRuntimeSentinel } from '../../runtimeIdentity';
import './index.css';

type TabKey = 'all' | 'pending' | 'done';

interface ApiResponse {
  code?: number;
  message?: string;
  items?: WorkItem[];
  hasMore?: boolean;
  readonlyMode?: boolean;
}

export default function Index() {
  const [activeTab, setActiveTab] = useState<TabKey>('all');
  const [keyword, setKeyword] = useState('');
  const [items, setItems] = useState<WorkItem[]>([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [compactMode, setCompactMode] = useState(false);
  const [readonlyMode, setReadonlyMode] = useState(false);
  const [visitCount, setVisitCount] = useState(0);

  const fetchList = useCallback((targetTab: TabKey, targetPage: number, append: boolean, kw: string) => {
    setLoading(true);
    setErrorMsg('');
    const query = `tab=${targetTab}&page=${targetPage}${kw ? `&q=${encodeURIComponent(kw)}` : ''}`;
    Taro.request<ApiResponse>({
      url: `https://api.example.test/workorders?${query}`,
      method: 'GET',
      success: (res) => {
        const body = res.data || {};
        if (res.statusCode >= 400 || (typeof body.code === 'number' && body.code !== 0)) {
          setErrorMsg(body.message || '加载失败，请重试');
          setLoading(false);
          return;
        }
        const incoming = Array.isArray(body.items) ? body.items : [];
        if (typeof body.readonlyMode === 'boolean') {
          setReadonlyMode(body.readonlyMode);
        }
        if (append) {
          setItems((prev) => {
            const seen = new Set(prev.map((x) => x.id));
            const merged = [...prev];
            for (const item of incoming) {
              if (!seen.has(item.id)) {
                seen.add(item.id);
                merged.push(item);
              }
            }
            return merged;
          });
        } else {
          setItems(incoming);
        }
        setPage(targetPage);
        setHasMore(Boolean(body.hasMore));
        setLoading(false);
      },
      fail: () => {
        setErrorMsg('加载失败，请重试');
        setLoading(false);
      }
    });
  }, []);

  useEffect(() => {
    try {
      const savedCompact = Taro.getStorageSync('pref_compact');
      if (savedCompact === true || savedCompact === 'true') {
        setCompactMode(true);
      }
    } catch (_) {
      // ignore storage read error
    }
    fetchList('all', 1, false, '');
  }, [fetchList]);

  const handleTabChange = (tab: TabKey) => {
    setActiveTab(tab);
    fetchList(tab, 1, false, keyword);
  };

  const handleLoadMore = () => {
    if (!hasMore || loading) return;
    fetchList(activeTab, page + 1, true, keyword);
  };

  const handleRetry = () => {
    fetchList(activeTab, 1, false, keyword);
  };

  const handleToggleCompact = () => {
    const next = !compactMode;
    setCompactMode(next);
    try {
      Taro.setStorageSync('pref_compact', next);
    } catch (_) {
      // ignore
    }
  };

  const handleSearch = () => {
    fetchList(activeTab, 1, false, keyword);
  };

  const handleSelectItem = (item: WorkItem) => {
    setVisitCount((c) => c + 1);
    Taro.navigateTo({
      url: `/pages/detail/index?id=${encodeURIComponent(item.id)}&title=${encodeURIComponent(item.title)}&status=${encodeURIComponent(item.status)}`
    });
  };

  return (
    <View className='page-container'>
      <View className='header'>
        <Text className='header__title'>工单工作台</Text>
        <Text className='header__mode' data-testid='view-mode'>
          {compactMode ? '精简视图' : '标准视图'}
        </Text>
      </View>

      {ENABLE_PROBE && (
        <Text className='runtime-sentinel' data-testid='runtime-sentinel'>
          {computeRuntimeSentinel(7)}
        </Text>
      )}

      <View className='toolbar'>
        <Input
          className='search-input'
          data-testid='search-input'
          value={keyword}
          placeholder='输入关键字'
          onInput={(e) => setKeyword(e.detail.value)}
        />
        <Button size='mini' className='btn-search' data-testid='btn-search' onClick={handleSearch}>
          搜索
        </Button>
        <Button
          size='mini'
          className='btn-toggle-mode'
          data-testid='btn-toggle-mode'
          onClick={handleToggleCompact}
        >
          切换视图
        </Button>
      </View>

      <View className='tabs'>
        <Button
          size='mini'
          className={activeTab === 'all' ? 'tab tab--active' : 'tab'}
          data-testid='tab-all'
          onClick={() => handleTabChange('all')}
        >
          全部
        </Button>
        <Button
          size='mini'
          className={activeTab === 'pending' ? 'tab tab--active' : 'tab'}
          data-testid='tab-pending'
          onClick={() => handleTabChange('pending')}
        >
          待处理
        </Button>
        <Button
          size='mini'
          className={activeTab === 'done' ? 'tab tab--active' : 'tab'}
          data-testid='tab-done'
          onClick={() => handleTabChange('done')}
        >
          已完成
        </Button>
      </View>

      <View className='status-bar'>
        <Text data-testid='item-count'>共 {items.length} 条</Text>
        <Text data-testid='visit-count'>详情访问 {visitCount} 次</Text>
      </View>

      {errorMsg ? (
        <View className='error-box' data-testid='error-box'>
          <Text className='error-box__text' data-testid='error-text'>
            {errorMsg}
          </Text>
          <Button size='mini' className='btn-retry' data-testid='btn-retry' onClick={handleRetry}>
            重新加载
          </Button>
        </View>
      ) : items.length === 0 && !loading ? (
        <View className='empty-box' data-testid='empty-box'>
          <Text className='empty-box__text'>暂无符合条件的记录</Text>
        </View>
      ) : (
        <View className='list-box' data-testid='list-box'>
          {items.map((item) => (
            <ItemCard
              key={item.id}
              item={item}
              compact={compactMode}
              readonlyMode={readonlyMode}
              onSelect={handleSelectItem}
            />
          ))}
          <View className='footer'>
            {hasMore ? (
              <Button
                size='mini'
                className='btn-load-more'
                data-testid='btn-load-more'
                onClick={handleLoadMore}
              >
                加载更多
              </Button>
            ) : (
              <Text className='footer__end' data-testid='list-end'>
                已加载全部
              </Text>
            )}
          </View>
        </View>
      )}
    </View>
  );
}

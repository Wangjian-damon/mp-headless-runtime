<template>
  <view class="page-wrap">
    <view class="header-bar">
      <text class="page-title">UniApp Vue3 工单台</text>
      <u-tag custom-class="hdr-tag" :text="`待审 ${store.pendingCount} / 已审 ${store.approvedCount}`" type="info" />
    </view>

    <rich-text class="notice-bar" :nodes="richNotice" />

    <view class="filter-panel">
      <input
        class="kw-input"
        placeholder="搜索工单标题或编号"
        :value="keyword"
        @input="onKeywordInput"
      />
      <view class="filter-row">
        <picker mode="selector" :range="statusLabels" :value="statusIndex" @change="onStatusChange">
          <view class="picker-trigger">状态筛选:{{ statusLabels[statusIndex] }}</view>
        </picker>
        <view class="urgent-toggle">
          <text>仅看加急</text>
          <switch class="urgent-switch" :checked="onlyUrgent" @change="onUrgentChange" />
        </view>
      </view>
      <view class="ref-tools">
        <button class="btn-ref-ping" @click="pingFirstCardRef">调用子组件Ref</button>
        <text class="ref-output">{{ refResult }}</text>
      </view>
    </view>

    <view v-if="loading" class="state-box">加载中...</view>
    <view v-else-if="filteredItems.length === 0" class="state-box">暂无匹配工单</view>
    <view v-else class="order-list">
      <OrderCard
        v-for="(item, idx) in filteredItems"
        :key="item.id"
        :ref="(el) => setCardRef(idx, el)"
        :item="item"
        @approve="handleQuickApprove"
      >
        <template #badge="{ item: slotItem, urgent }">
          <u-tag
            :text="urgent ? '加急' : slotItem.status === 'approved' ? '已审批' : '待审批'"
            :type="slotItem.status === 'approved' ? 'success' : urgent ? 'warn' : 'info'"
          />
        </template>
        <text class="card-meta">金额:¥{{ item.amount }} · 申请人:{{ item.owner }}</text>
        <template #footer>
          <button class="btn-detail" @click="openDetail(item.id)">查看详情 {{ item.id }}</button>
        </template>
      </OrderCard>
    </view>

    <view class="status-foot">
      <text class="last-action">最近动作:{{ store.lastAction }}</text>
    </view>
  </view>
</template>

<script setup>
import { ref, computed } from 'vue';
import { onLoad } from '@dcloudio/uni-app';
import { useOrdersStore } from '../../stores/orders.js';
import OrderCard from '../../components/OrderCard.vue';

const store = useOrdersStore();
const loading = ref(true);
const keyword = ref('');
const statusLabels = ['全部', '待审批', '已审批'];
const statusValues = ['all', 'pending', 'approved'];
const statusIndex = ref(0);
const onlyUrgent = ref(false);
const refResult = ref('REF_IDLE');
const cardRefs = [];

const richNotice = '<div style="font-size: 26rpx; color: #1d4ed8; padding: 12rpx;">公告：请在今日18点前完成加急工单审批</div>';

function setCardRef(idx, el) {
  if (el) cardRefs[idx] = el;
}

const filteredItems = computed(() => {
  const kw = keyword.value.trim().toLowerCase();
  const st = statusValues[statusIndex.value];
  return store.items.filter((item) => {
    if (st !== 'all' && item.status !== st) return false;
    if (onlyUrgent.value && item.priority !== 'high') return false;
    if (kw && !`${item.id} ${item.title} ${item.owner}`.toLowerCase().includes(kw)) return false;
    return true;
  });
});

function fetchOrders() {
  loading.value = true;
  const tenant = uni.getStorageSync('tenant') || 'default';
  uni.request({
    url: `https://api.uniapp-v3.test/orders?tenant=${tenant}`,
    method: 'GET',
    success: (res) => {
      const list = res.data?.items || [];
      store.setOrders(list);
      loading.value = false;
    },
    fail: () => {
      loading.value = false;
    }
  });
}

onLoad(() => {
  fetchOrders();
});

function onKeywordInput(e) {
  keyword.value = String(e.detail?.value ?? '');
}

function onStatusChange(e) {
  statusIndex.value = Number(e.detail?.value ?? 0);
}

function onUrgentChange(e) {
  onlyUrgent.value = Boolean(e.detail?.value);
}

function handleQuickApprove(id) {
  store.approveOrder(id);
  uni.request({
    url: 'https://api.uniapp-v3.test/orders/approve',
    method: 'POST',
    data: { id, source: 'quick' },
    success: () => {
      uni.showToast({ title: `已快速审批 ${id}`, icon: 'success' });
    }
  });
}

function pingFirstCardRef() {
  const first = cardRefs[0];
  if (first && typeof first.markHighlighted === 'function') {
    refResult.value = first.markHighlighted(true);
  } else {
    refResult.value = 'REF_MISSING';
  }
}

function openDetail(id) {
  uni.navigateTo({
    url: `/subpkg/detail/index?id=${id}&from=index`
  });
}
</script>

<style scoped>
.page-wrap {
  padding: 24rpx;
}
.header-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 16rpx;
}
.page-title {
  font-size: 36rpx;
  font-weight: 700;
}
.hdr-tag {
  border: 2rpx solid #0284c7;
}
.filter-panel {
  background: #ffffff;
  border-radius: 16rpx;
  padding: 20rpx;
  margin-bottom: 20rpx;
}
.kw-input {
  border: 2rpx solid #d1d5db;
  border-radius: 10rpx;
  padding: 12rpx 16rpx;
  margin-bottom: 16rpx;
}
.filter-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.picker-trigger {
  padding: 10rpx 16rpx;
  background: #f3f4f6;
  border-radius: 8rpx;
}
.ref-tools {
  display: flex;
  align-items: center;
  gap: 16rpx;
  margin-top: 16rpx;
}
.state-box {
  padding: 60rpx 20rpx;
  text-align: center;
  color: #6b7280;
}
.status-foot {
  margin-top: 20rpx;
  font-size: 24rpx;
  color: #4b5563;
}
</style>

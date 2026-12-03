<template>
  <view class="detail-wrap">
    <view class="detail-header">
      <text class="detail-title">工单详情:{{ orderId }}</text>
      <text class="detail-from">来源:{{ fromPage }}</text>
    </view>
    <view v-if="order" class="detail-card">
      <text class="d-line">标题:{{ order.title }}</text>
      <text class="d-line">状态:{{ order.status === 'approved' ? '已审批' : '待审批' }}</text>
      <text class="d-line">金额:¥{{ order.amount }}</text>
      <button class="btn-detail-approve" @click="confirmApprove">确认审批并返回</button>
    </view>
    <view v-else class="detail-empty">未找到工单</view>
    <view class="rect-box">
      <button class="btn-measure" @click="measureHeader">测量头部尺寸</button>
      <text class="rect-text">{{ rectSummary }}</text>
    </view>
  </view>
</template>

<script setup>
import { ref, computed, getCurrentInstance } from 'vue';
import { onLoad } from '@dcloudio/uni-app';
import { useOrdersStore } from '../../stores/orders.js';

const store = useOrdersStore();
const instance = getCurrentInstance();
const orderId = ref('');
const fromPage = ref('');
const rectSummary = ref('RECT_IDLE');

const order = computed(() => store.findById(orderId.value));

onLoad((options) => {
  orderId.value = String(options?.id || '');
  fromPage.value = String(options?.from || '');
});

function confirmApprove() {
  uni.showModal({
    title: '审批确认',
    content: `确定审批工单 ${orderId.value} 吗？`,
    success: (res) => {
      if (res.confirm) {
        store.approveOrder(orderId.value);
        uni.showToast({ title: '详情审批成功', icon: 'success' });
        uni.navigateBack({ delta: 1 });
      }
    }
  });
}

function measureHeader() {
  const query = uni.createSelectorQuery().in(instance?.proxy);
  query
    .select('.detail-header')
    .boundingClientRect((rect) => {
      rectSummary.value = rect ? `RECT_OK:${rect.width || 0}` : 'RECT_NULL';
    })
    .exec();
}
</script>

<style scoped>
.detail-wrap {
  padding: 28rpx;
}
.detail-header {
  background: #ffffff;
  padding: 24rpx;
  border-radius: 16rpx;
  margin-bottom: 20rpx;
}
.detail-title {
  display: block;
  font-size: 34rpx;
  font-weight: 700;
}
.detail-card {
  background: #ffffff;
  padding: 24rpx;
  border-radius: 16rpx;
}
.d-line {
  display: block;
  margin-bottom: 12rpx;
}
.rect-box {
  margin-top: 24rpx;
}
</style>

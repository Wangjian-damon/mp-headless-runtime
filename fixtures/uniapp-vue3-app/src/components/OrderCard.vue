<template>
  <view class="order-card" :class="{ 'order-card--selected': highlighted }">
    <view class="card-head">
      <text class="card-title">{{ item.id }} · {{ item.title }}</text>
      <slot name="badge" :item="item" :urgent="item.priority === 'high'"></slot>
    </view>
    <view class="card-body">
      <slot></slot>
    </view>
    <view class="card-foot">
      <slot name="footer"></slot>
      <button class="btn-approve" @click.stop="onApprove">快速审批 {{ item.id }}</button>
    </view>
  </view>
</template>

<script>
export default {
  options: {
    virtualHost: true
  }
};
</script>

<script setup>
import { ref } from 'vue';

const props = defineProps({
  item: {
    type: Object,
    required: true
  }
});

const emit = defineEmits(['approve']);
const highlighted = ref(false);

function onApprove() {
  highlighted.value = true;
  emit('approve', props.item.id);
}

function markHighlighted(flag) {
  highlighted.value = Boolean(flag);
  return `CARD_MARKED:${props.item.id}:${highlighted.value}`;
}

defineExpose({
  markHighlighted
});
</script>

<style scoped>
.order-card {
  background: #ffffff;
  border-radius: 16rpx;
  padding: 24rpx;
  margin-bottom: 20rpx;
  border: 2rpx solid #e5e7eb;
}
.order-card--selected {
  border-color: #2563eb;
  background: #eff6ff;
}
.card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12rpx;
}
.card-title {
  font-size: 30rpx;
  font-weight: 600;
}
.card-foot {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-top: 16rpx;
}
.btn-approve {
  font-size: 24rpx;
  padding: 8rpx 20rpx;
}
</style>

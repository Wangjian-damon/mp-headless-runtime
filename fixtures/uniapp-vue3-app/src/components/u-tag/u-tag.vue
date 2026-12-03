<template>
  <view class="u-tag-pill custom-class" :class="typeClass">
    <text class="u-tag-text">{{ text }}</text>
  </view>
</template>

<script>
export default {
  options: {
    virtualHost: true,
    styleIsolation: 'shared'
  },
  externalClasses: ['custom-class'],
  props: {
    text: {
      type: String,
      default: ''
    },
    type: {
      type: String,
      default: 'info'
    }
  },
  computed: {
    typeClass() {
      return `u-tag--${this.type}`;
    }
  }
};
</script>

<style scoped>
.u-tag-pill {
  display: inline-flex;
  padding: 6rpx 16rpx;
  border-radius: 999rpx;
  font-size: 22rpx;
}
.u-tag--info {
  background: #e0f2fe;
  color: #0369a1;
}
.u-tag--warn {
  background: #fef3c7;
  color: #b45309;
}
.u-tag--success {
  background: #dcfce7;
  color: #15803d;
}
</style>

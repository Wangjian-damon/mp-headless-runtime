import { defineStore } from 'pinia';
import { ref, computed } from 'vue';

export const useOrdersStore = defineStore('orders', () => {
  const items = ref([]);
  const loaded = ref(false);
  const lastAction = ref('READY');

  const pendingCount = computed(() => items.value.filter((it) => it.status === 'pending').length);
  const approvedCount = computed(() => items.value.filter((it) => it.status === 'approved').length);

  function setOrders(list) {
    items.value = Array.isArray(list) ? list.map((x) => ({ ...x })) : [];
    loaded.value = true;
  }

  function findById(id) {
    return items.value.find((it) => it.id === id) || null;
  }

  function approveOrder(id) {
    const target = items.value.find((it) => it.id === id);
    if (!target) return false;
    target.status = 'approved';
    lastAction.value = `APPROVED:${id}`;
    return true;
  }

  return {
    items,
    loaded,
    lastAction,
    pendingCount,
    approvedCount,
    setOrders,
    findById,
    approveOrder
  };
});

package dev.providence.story.bridge;

import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;

/**
 * Shared, server-authoritative player inventory helpers for story capabilities.
 * Additions never silently lose leftovers (they drop at the player), and removals
 * are atomic: no item is consumed unless the full requested quantity is present.
 */
public final class InventoryOps {
    private InventoryOps() {}

    public static int count(ServerPlayer player, Item item) {
        int total = 0;
        var inventory = player.getInventory();
        for (int i = 0; i < inventory.getContainerSize(); i++) {
            ItemStack stack = inventory.getItem(i);
            if (!stack.isEmpty() && stack.is(item)) total += stack.getCount();
        }
        return total;
    }

    public static boolean has(ServerPlayer player, Item item, int amount) {
        return amount > 0 && count(player, item) >= amount;
    }

    /**
     * Adds a stack to the player's inventory. Any remainder is dropped at the player
     * instead of vanishing; returns true when the whole stack fit without dropping.
     */
    public static boolean add(ServerPlayer player, ItemStack stack) {
        if (player == null || stack == null || stack.isEmpty()) return false;
        ItemStack copy = stack.copy();
        boolean fullyAdded = player.getInventory().add(copy);
        if (!copy.isEmpty()) {
            player.drop(copy, false);
        }
        player.getInventory().setChanged();
        return fullyAdded && copy.isEmpty();
    }

    public static boolean addById(ServerPlayer player, String itemId, int count) {
        if (player == null || count <= 0 || itemId == null || itemId.isBlank()) return false;
        ResourceLocation id = ResourceLocation.tryParse(itemId.trim());
        if (id == null || !BuiltInRegistries.ITEM.containsKey(id)) return false;
        return add(player, new ItemStack(BuiltInRegistries.ITEM.get(id), count));
    }

    public static int countById(ServerPlayer player, String itemId) {
        if (player == null || itemId == null || itemId.isBlank()) return 0;
        ResourceLocation id = ResourceLocation.tryParse(itemId.trim());
        if (id == null || !BuiltInRegistries.ITEM.containsKey(id)) return 0;
        return count(player, BuiltInRegistries.ITEM.get(id));
    }

    /** Atomically removes exactly {@code amount} matching items; returns false with no changes if short. */
    public static boolean remove(ServerPlayer player, Item item, int amount) {
        if (player == null || item == null || amount <= 0) return false;
        if (count(player, item) < amount) return false;
        var inventory = player.getInventory();
        int left = amount;
        for (int i = 0; i < inventory.getContainerSize() && left > 0; i++) {
            ItemStack stack = inventory.getItem(i);
            if (stack.isEmpty() || !stack.is(item)) continue;
            int take = Math.min(left, stack.getCount());
            stack.shrink(take);
            left -= take;
            if (stack.isEmpty()) inventory.setItem(i, ItemStack.EMPTY);
        }
        inventory.setChanged();
        return left == 0;
    }

    public static boolean removeById(ServerPlayer player, String itemId, int amount) {
        if (player == null || itemId == null || itemId.isBlank() || amount <= 0) return false;
        ResourceLocation id = ResourceLocation.tryParse(itemId.trim());
        if (id == null || !BuiltInRegistries.ITEM.containsKey(id)) return false;
        return remove(player, BuiltInRegistries.ITEM.get(id), amount);
    }
}
